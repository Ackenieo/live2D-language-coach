import type { Result } from '@vladmandic/human';

export type ModelResultSample = {
  humanVersion: string;
  videoTimeMs: number;
  startedAtMs: number;
  completedAtMs: number;
  timelineVersion: number;
  emotionEnabled: boolean;
  usedByApp: boolean;
  result: Result;
};

// Bound the text retained in the tab, including on long camera sessions.
const MAX_LOG_CHARS = 32 * 1024 * 1024;

export class ModelResultLog {
  readonly startedAtMs = performance.now();
  private readonly startedAt = new Date().toISOString();
  private readonly lines: string[];
  private length: number;
  frameCount = 0;
  markerCount = 0;
  limitReached = false;

  constructor(source: 'camera' | 'file') {
    const header = JSON.stringify({ type: 'session', schemaVersion: 1, startedAt: this.startedAt, source }) + '\n';
    this.lines = [header];
    this.length = header.length;
  }

  addSample(sample: ModelResultSample): boolean {
    if (sample.startedAtMs < this.startedAtMs || this.limitReached) return false;
    const { result, startedAtMs, completedAtMs, ...metadata } = sample;
    const { face, width, height, performance, timestamp, error } = result;
    const added = this.append({
      type: 'inference',
      sequence: this.frameCount + 1,
      elapsedMs: startedAtMs - this.startedAtMs,
      inferenceDurationMs: completedAtMs - startedAtMs,
      ...metadata,
      // Keep Human's face fields as returned, excluding live tensor handles.
      raw: { face: face.map(({ tensor: _tensor, ...data }) => data), width, height, performance, timestamp, error },
    });
    if (added) this.frameCount++;
    return added;
  }

  addMarker(videoTimeMs: number): boolean {
    const added = this.append({
      type: 'marker',
      marker: this.markerCount + 1,
      elapsedMs: performance.now() - this.startedAtMs,
      videoTimeMs,
      afterSequence: this.frameCount,
    });
    if (added) this.markerCount++;
    return added;
  }

  download(): void {
    const end = JSON.stringify({ type: 'summary', frameCount: this.frameCount, markerCount: this.markerCount,
      limitReached: this.limitReached }) + '\n';
    const url = URL.createObjectURL(new Blob([...this.lines, end], { type: 'application/x-ndjson' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `human-model-${this.startedAt.replace(/[:.]/g, '-')}.jsonl`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private append(record: object): boolean {
    if (this.limitReached) return false;
    const line = JSON.stringify(record) + '\n';
    if (this.length + line.length > MAX_LOG_CHARS) {
      this.limitReached = true;
      return false;
    }
    this.lines.push(line);
    this.length += line.length;
    return true;
  }
}
