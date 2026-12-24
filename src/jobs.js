'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { compressPdf } = require('./compressor');

/**
 * In-memory job queue for compressions. Uploads and results live only in
 * RAM and are dropped after a while; nothing is written to disk.
 */
class JobQueue {
  /**
   * @param {{concurrency?: number, maxQueued?: number, ttlMs?: number, deadlineMs?: number}} [opts]
   */
  constructor(opts = {}) {
    this.concurrency = opts.concurrency || 1;
    this.maxQueued = opts.maxQueued || 25;
    this.ttlMs = opts.ttlMs || 15 * 60 * 1000;
    this.deadlineMs = opts.deadlineMs;
    this.jobs = new Map();
    this.waiting = [];
    this.running = 0;
    this.sweeper = setInterval(() => this.sweep(), 60 * 1000);
    this.sweeper.unref();
  }

  /** Number of jobs not finished yet. */
  get pending() {
    return this.waiting.length + this.running;
  }

  /**
   * @param {{name: string, buffer: Buffer, options: object}} input
   * @returns {object} the job
   */
  create({ name, buffer, options }) {
    if (this.pending >= this.maxQueued) {
      const e = new Error('The server is busy with other files. Please try again in a moment.');
      e.status = 503;
      throw e;
    }
    const job = {
      id: crypto.randomUUID(),
      name,
      input: buffer,
      options,
      state: 'queued',
      progress: { stage: 'queued', message: 'Waiting in queue…', fraction: 0 },
      result: null,
      error: null,
      createdAt: Date.now(),
      finishedAt: null,
      events: new EventEmitter(),
    };
    job.events.setMaxListeners(50);
    this.jobs.set(job.id, job);
    this.waiting.push(job);
    this.pump();
    return job;
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  /** Public, serialisable view of a job. */
  view(job) {
    const v = { id: job.id, name: job.name, state: job.state, progress: job.progress, size: job.input ? job.input.length : undefined };
    if (job.result) {
      const { buffer, ...meta } = job.result; // eslint-disable-line no-unused-vars
      v.result = meta;
    }
    if (job.error) v.error = job.error;
    return v;
  }

  pump() {
    while (this.running < this.concurrency && this.waiting.length) {
      const job = this.waiting.shift();
      this.run(job);
    }
  }

  async run(job) {
    this.running++;
    job.state = 'running';
    this.emit(job, 'progress', { stage: 'starting', message: 'Starting…', fraction: 0 });
    try {
      const result = await compressPdf(job.input, {
        ...job.options,
        deadlineMs: this.deadlineMs || job.options.deadlineMs,
        onProgress: (p) => this.emit(job, 'progress', p),
      });
      job.result = result;
      job.state = 'done';
      job.input = null; // free the upload; the result is all we need now
      this.emit(job, 'done', this.view(job).result);
    } catch (err) {
      job.state = 'error';
      job.error = err.status && err.status < 500 ? err.message : 'Compression failed due to an internal error.';
      if (!err.status || err.status >= 500) console.error(err);
      job.input = null;
      this.emit(job, 'error', { error: job.error });
    } finally {
      job.finishedAt = Date.now();
      this.running--;
      this.pump();
    }
  }

  emit(job, type, data) {
    if (type === 'progress') job.progress = data;
    job.events.emit('event', { type, data });
  }

  sweep(now = Date.now()) {
    for (const [id, job] of this.jobs) {
      if (job.finishedAt && now - job.finishedAt > this.ttlMs) this.jobs.delete(id);
    }
  }

  close() {
    clearInterval(this.sweeper);
  }
}

module.exports = { JobQueue };
