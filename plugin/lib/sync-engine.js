'use strict';
// Local-First sync engine: signed log is always written first; the relay is a
// replaceable TransportAdapter. Handles outbox flush, cursor catch-up, gap
// repair, seen_heads withholding checks and equivocation freezing.
const { makeErr } = require('./identity');

class SyncEngine {
  constructor({ log, transport, now = () => Date.now(), onChange = null }) {
    if (!log || !transport) throw makeErr('E_ENGINE', 'log and transport required');
    this.log = log;
    this.transport = transport;
    this.now = now;
    this.onChange = onChange;
    this.connected = false;
    this.outbox = new Map(); // event_id -> event (local-first outbox)
    this.stats = {
      accepted: 0, duplicates: 0, rejected: 0, equivocations: 0,
      withholdSuspects: 0, gapsDetected: 0, published: 0, outboxFlushed: 0, conflicts: 0,
    };
    this.receivedEvents = [];
    this._subscribed = false;
    this._catchingUp = null;
    this._pendingCatchUp = new Set();
    this.log.onWithholdSuspect = () => {
      this.stats.withholdSuspects = this.log.withholdSuspects.length;
      const rec = this.log.withholdSuspects[this.log.withholdSuspects.length - 1];
      if (rec) this._scheduleCatchUp(rec.stream_member);
    };
    this.log.onEquivocation = () => { this.stats.equivocations = this.log.equivocations.length; };
  }

  async connect(invite, opts = {}) {
    if (!this._subscribed) {
      this.transport.subscribe(
        (ev, meta) => this._onRemoteEvent(ev, meta),
        (state) => {
          this.connectionState = state;
          if (state === 'connected') this.connected = true;
          else if (state === 'disconnected') this.connected = false;
          this.onChange?.('connection-state', { state });
        },
      );
      this._subscribed = true;
    }
    await this.transport.connect(invite, opts);
    this.connected = true;
    await this.catchUp();
    await this.flushOutbox();
    await this.sendAck();
    this.onChange?.('connect');
    return { connected: true, heads: this.log.seenHeads(), cursor: this.log.cursor() };
  }

  async _onRemoteEvent(ev, meta = {}) {
    if (!ev) return;
    const beforeWithhold = this.log.withholdSuspects.length;
    const res = this.log.ingest(ev);
    if (res.ok) {
      if (res.status === 'duplicate') {
        this.stats.duplicates++;
      } else {
        this.stats.accepted++;
        this.receivedEvents.push(ev);
      }
      if (this.log.gaps().length > 0) this.stats.gapsDetected = this.log.gaps().length;
      if (this.log.gaps().some((g) => g.member_id === ev.member_id)) this._scheduleCatchUp(ev.member_id);
      this.log.reconcileWithholdSuspects();
      this.stats.withholdSuspects = this.log.withholdSuspects.length;
      const reconciled = Math.max(0, beforeWithhold - this.log.withholdSuspects.length);
      if (reconciled > 0) this.onChange?.('withhold_resolved', { count: reconciled });
      await this.sendAck().catch(() => {});
      this.onChange?.('event', ev);
    } else if (res.status === 'equivocation') {
      this.stats.equivocations = this.log.equivocations.length;
      this.onChange?.('equivocation', ev);
    } else {
      this.stats.rejected++;
      this.onChange?.('event-rejected', { code: res.code || 'E_INGEST_REJECTED', status: res.status || 'rejected', event_type: ev && ev.type });
    }
  }

  _scheduleCatchUp(memberId) {
    this._pendingCatchUp.add(memberId);
    if (this._catchingUp) return this._catchingUp;
    this._catchingUp = (async () => {
      // Let the current ingest stack settle, then drain pending repairs.
      await new Promise((r) => setImmediate(r));
      while (this._pendingCatchUp.size > 0 && this.connected) {
        const member = this._pendingCatchUp.values().next().value;
        this._pendingCatchUp.delete(member);
        try { await this.catchUp(member); } catch { /* keep gap_suspect for next reconnect */ }
      }
    })().finally(() => { this._catchingUp = null; });
    return this._catchingUp;
  }

  /**
   * Pull missing ranges per member. Cursor = contiguous head. After reconnect
   * the relay's cursor_heads plus any locally observed gaps drive replay.
   */
  async catchUp(onlyMember = null) {
    if (!this.connected) return { pulled: 0 };
    const beforeWithhold = this.log.withholdSuspects.length;
    const relayHeads = this.transport.cursorHeads || {};
    const members = new Set([...Object.keys(relayHeads), ...this.log.streams.keys()]);
    if (onlyMember) members.add(onlyMember);
    let pulled = 0;
    for (const member of members) {
      if (onlyMember && member !== onlyMember) continue;
      if (this.log.frozen) break;
      const remoteHead = Number(relayHeads[member] || 0);
      let target = Math.max(remoteHead, this.log.maxSeq(member));
      // If we have a trailing gap below maxSeq, also repair missing interval.
      const gap = this.log.gaps().find((g) => g.member_id === member);
      if (gap) target = Math.max(target, gap.to_seq);
      let from = this.log.contiguousHead(member) + 1;
      let pages = 0;
      while (from <= target && pages < 200 && !this.log.frozen) {
        const events = await this.transport.pull(member, from, 100);
        pages++;
        if (!events || events.length === 0) break;
        let maxSeen = from - 1;
        for (const ev of events) {
          const r = this.log.ingest(ev);
          if (r.ok) {
            if (r.status === 'duplicate') this.stats.duplicates++;
            else {
              this.stats.accepted++;
              pulled++;
              this.receivedEvents.push(ev);
              this.onChange?.('event', ev);
            }
          } else if (r.status === 'equivocation') {
            this.stats.equivocations = this.log.equivocations.length;
          } else {
            this.stats.rejected++;
            this.onChange?.('event-rejected', { code: r.code || 'E_INGEST_REJECTED', status: r.status || 'rejected', event_type: ev && ev.type });
          }
          if (Number.isInteger(ev.seq) && ev.seq > maxSeen) maxSeen = ev.seq;
        }
        from = this.log.contiguousHead(member) + 1;
        if (maxSeen < from - 1 && maxSeen <= from - 1) {
          if (from <= target && events.length < 100) break;
        }
        if (events.length < 100 && from > maxSeen) break;
      }
      this.stats.gapsDetected = this.log.gaps().length;
    }
    // Re-evaluate seen_heads claims only after the sync pass has pulled missing events.
    this.log.reconcileWithholdSuspects();
    this.stats.withholdSuspects = this.log.withholdSuspects.length;
    const reconciled = Math.max(0, beforeWithhold - this.log.withholdSuspects.length);
    if (reconciled > 0) this.onChange?.('withhold_resolved', { count: reconciled });
    if (pulled > 0) {
      await this.sendAck().catch(() => {});
      this.onChange?.('catchup');
    }
    return { pulled };
  }

  /** Rebuild outbox from unconfirmed locally-signed log events after restart/reconnect. */
  seedOutboxFromEvents(events, confirmedHeads = {}, localMemberIds = null) {
    let seeded = 0;
    const heads = confirmedHeads || {};
    const localIds = Array.isArray(localMemberIds) ? new Set(localMemberIds) : null;
    for (const ev of (Array.isArray(events) ? events : [])) {
      if (!ev || !ev.event_id || !ev.member_id || !Number.isInteger(ev.seq)) continue;
      if (localIds && !localIds.has(ev.member_id)) continue;
      const confirmed = Number(heads[ev.member_id] || 0);
      if (ev.seq > confirmed && !this.outbox.has(ev.event_id)) {
        this.outbox.set(ev.event_id, ev);
        seeded++;
      }
    }
    return seeded;
  }

  async flushOutbox() {
    if (!this.connected) return { flushed: 0, remaining: this.outbox.size };
    let flushed = 0;
    for (const [eventId, ev] of [...this.outbox.entries()]) {
      if (this.log.frozen) break;
      try {
        const ack = await this.transport.publish(ev);
        this.outbox.delete(eventId);
        flushed++;
        this.stats.published++;
        this.stats.outboxFlushed++;
        if (ack && ack.status === 'conflict') {
          this.stats.conflicts++;
          // Never trust the relay's verbal CONFLICT: pull both signed events
          // and let the signed log record equivocation evidence.
          try {
            const evs = await this.transport.pull(ev.member_id, ev.seq, 10);
            for (const e of evs || []) this.log.ingest(e, { evidence: true });
          } catch { /* will surface on next catchUp */ }
        }
      } catch (e) {
        // Keep in outbox for next reconnect. Non-retryable still retained so
        // an operator can inspect; stop flushing to preserve order.
        this.lastPublishError = e;
        break;
      }
    }
    if (flushed > 0) this.onChange?.('outbox');
    return { flushed, remaining: this.outbox.size };
  }

  async publish(type, payload, opts = {}) {
    const seenHeads = this.log.seenHeads();
    const ev = this.log.appendLocal(type, payload, { ...opts, seenHeads });
    this.outbox.set(ev.event_id, ev);
    if (this.connected) {
      try {
        const ack = await this.transport.publish(ev);
        this.outbox.delete(ev.event_id);
        this.stats.published++;
        if (ack && ack.status === 'conflict') {
          this.stats.conflicts++;
          try {
            const evs = await this.transport.pull(ev.member_id, ev.seq, 10);
            for (const e of evs || []) this.log.ingest(e, { evidence: true });
          } catch { /* ignore */ }
        }
        this.onChange?.('publish', ev);
        return { event: ev, ack };
      } catch (e) {
        this.lastPublishError = e;
        // Outbox-first: event stays queued for reconnect/replay.
        this.onChange?.('queued', ev);
        return { event: ev, ack: null, queued: true, error: e.code || e.message };
      }
    }
    this.onChange?.('queued', ev);
    return { event: ev, ack: null, queued: true };
  }

  async sendAck() {
    if (!this.connected) return;
    await this.transport.ack(this.log.cursor());
  }

  async disconnect() {
    this.connected = false;
    await this.transport.close();
  }
}

module.exports = { SyncEngine };
