type Point = readonly [number, number, number?];

export type VisualSpeechFace = {
  annotations?: {
    lipsUpperInner?: readonly Point[];
    lipsLowerInner?: readonly Point[];
  };
  faceScore?: number;
  rotation?: { angle: { yaw: number; pitch?: number } } | null;
};

export type VisualSpeechState = 'no-speech-motion' | 'possible-speech' | 'normal-speech' | 'unknown';

type MouthMeasurement = { opening: number; width: number; yaw: number; pitch: number };
type MouthSample = MouthMeasurement & { timestampMs: number };

const MIN_OBSERVATION_MS = 300;
const MIN_SAMPLES = 4;
// 实测慢速推理间隔约为 430–478 ms，给偶发的调度延迟留出余量。
const MAX_SAMPLE_GAP_MS = 550;
// 保留慢速采样下跨多个间隔的开合轨迹，同时限制有效反转之间的停顿。
const WINDOW_MS = 2200;
const MAX_REVERSAL_GAP_MS = 850;
const RECENT_MOVEMENT_MS = 300;
const RECENT_CONTINUOUS_MOVEMENT_MS = 450;
const MAX_FRAME_POSE_CHANGE = Math.PI / 18; // 约 10°
const MAX_HISTORY_POSE_CHANGE = Math.PI / 12; // 约 15°
// 开口和开合幅度以嘴宽归一化，同时为整像素关键点保留最小变化门槛。
const MIN_OPENING = 0.06;
const MIN_OPENING_CHANGE = 0.04;
const MIN_GAP_CHANGE_PX = 1.75;
// 张嘴保持时的波动通常只占当前开口的一小部分。
const MIN_RELATIVE_OPENING_CHANGE = 0.30;
const MAX_SHORT_CYCLE_MS = 500;
const RECENT_SHORT_CYCLE_MS = 1200;
const MAX_CYCLE_START_OPENING = 0.045;
const MIN_CYCLE_CLOSING_CHANGE = 0.025;
const MIN_CYCLE_CONTINUATION_CHANGE = 0.03;
const MAX_REVERSAL_VALLEY_OPENING = 0.10;
const MAX_ONSET_SAMPLE_GAP_MS = 130;
const MAX_ONSET_START_OPENING = 0.04;
const MIN_ONSET_OPENING_CHANGE = 0.05;
const MAX_ONSET_WIDTH_RATIO = 1.05;
const RECENT_ONSET_MS = 300;
const MIN_CLOSED_OBSERVATION_MS = 150;
const MAX_STABLE_CLOSED_OPENING = 0.035;

function measureMouth(face: VisualSpeechFace | undefined): MouthMeasurement | undefined {
  const upperLip = face?.annotations?.lipsUpperInner;
  const lowerLip = face?.annotations?.lipsLowerInner;
  if (!upperLip || !lowerLip || upperLip.length < 3 || lowerLip.length < 3) return undefined;

  const score = face?.faceScore ?? 1;
  const { yaw = 0, pitch = 0 } = face?.rotation?.angle ?? {};
  const isFrontal = Math.abs(yaw) <= Math.PI / 3 && Math.abs(pitch) <= Math.PI / 4;
  if (!Number.isFinite(score) || score < 0.6 || !isFrontal) return undefined;

  // Human orders the inner contours left-to-right, with the corners on the lower contour.
  const left = lowerLip[0];
  const right = lowerLip[lowerLip.length - 1];
  const upperCenter = upperLip[Math.floor(upperLip.length / 2)];
  const lowerCenter = lowerLip[Math.floor(lowerLip.length / 2)];
  if (!left || !right || !upperCenter || !lowerCenter) return undefined;

  const widthX = right[0] - left[0];
  const widthY = right[1] - left[1];
  const width = Math.hypot(widthX, widthY);
  if (!Number.isFinite(width) || width < 12) return undefined;

  // Project the lip gap perpendicular to the mouth axis, then normalize by mouth width.
  const gapX = lowerCenter[0] - upperCenter[0];
  const gapY = lowerCenter[1] - upperCenter[1];
  const opening = Math.abs(widthX * gapY - widthY * gapX) / (width * width);
  return Number.isFinite(opening) && opening <= 1 ? { opening, width, yaw, pitch } : undefined;
}

function poseDistance(sample: MouthMeasurement, reference: MouthMeasurement): number {
  return Math.hypot(sample.yaw - reference.yaw, sample.pitch - reference.pitch);
}

function completesShortCycle(samples: MouthSample[], closing: MouthSample): boolean {
  let peak: MouthSample | undefined;
  for (let index = samples.length - 2; index >= 0; index--) {
    const sample = samples[index];
    if (closing.timestampMs - sample.timestampMs > MAX_SHORT_CYCLE_MS) break;

    if (peak && sample.opening <= MAX_CYCLE_START_OPENING) {
      const minRise = Math.max(MIN_OPENING_CHANGE, MIN_GAP_CHANGE_PX / Math.min(peak.width, sample.width));
      if (peak.opening - sample.opening >= minRise) return true;
    }

    const minFall = Math.max(MIN_CYCLE_CLOSING_CHANGE, 1 / Math.min(sample.width, closing.width));
    if (sample.opening >= MIN_OPENING && sample.opening - closing.opening >= minFall
      && (!peak || sample.opening > peak.opening)) peak = sample;
  }
  return false;
}

export class VisualSpeechEstimator {
  private samples: MouthSample[] = [];
  private state: VisualSpeechState = 'unknown';
  private lastShortMovementMs = -Infinity;
  private lastOnsetMs = -Infinity;

  reset(): void {
    this.samples = [];
    this.state = 'unknown';
    this.lastShortMovementMs = -Infinity;
    this.lastOnsetMs = -Infinity;
  }

  update(timestampMs: number, face?: VisualSpeechFace): VisualSpeechState {
    const mouth = measureMouth(face);
    if (!Number.isFinite(timestampMs) || mouth === undefined) {
      this.reset();
      return this.state;
    }

    const previous = this.samples[this.samples.length - 1];
    if (previous) {
      const gap = timestampMs - previous.timestampMs;
      if (gap === 0) return this.state;
      if (gap < 0 || gap > MAX_SAMPLE_GAP_MS || poseDistance(mouth, previous) > MAX_FRAME_POSE_CHANGE) this.reset();
    }

    this.samples = this.samples.filter((sample) => timestampMs - sample.timestampMs <= WINDOW_MS);
    // Keep the latest contiguous samples whose pose still matches the current frame.
    let firstCompatible = this.samples.length;
    while (firstCompatible > 0 && poseDistance(mouth, this.samples[firstCompatible - 1]) <= MAX_HISTORY_POSE_CHANGE) {
      firstCompatible--;
    }
    if (firstCompatible > 0) {
      this.samples = this.samples.slice(firstCompatible);
      this.lastShortMovementMs = -Infinity;
      this.lastOnsetMs = -Infinity;
    }
    const current = { timestampMs, ...mouth };
    this.samples.push(current);
    const previousSample = this.samples.length > 1 ? previous : undefined;
    // A fast opening from near closure gives provisional evidence before the first full cycle.
    if (previousSample && timestampMs - previousSample.timestampMs <= MAX_ONSET_SAMPLE_GAP_MS
      && previousSample.opening <= MAX_ONSET_START_OPENING && current.opening >= MIN_OPENING
      && current.opening - previousSample.opening >= MIN_ONSET_OPENING_CHANGE
      && current.width <= previousSample.width * MAX_ONSET_WIDTH_RATIO) {
      this.lastOnsetMs = timestampMs;
    }
    const shortMovementIsRecent = timestampMs - this.lastShortMovementMs <= RECENT_SHORT_CYCLE_MS;
    // A new episode needs a short open-close cycle. Further movement near closure can keep it active.
    const continuesShortCycle = shortMovementIsRecent && previousSample
      && Math.min(current.opening, previousSample.opening) <= MAX_CYCLE_START_OPENING
      && Math.abs(current.opening - previousSample.opening) >= Math.max(
        MIN_CYCLE_CONTINUATION_CHANGE, 1 / Math.min(current.width, previousSample.width),
      );
    const closesShortCycle = previousSample && current.opening < previousSample.opening
      && completesShortCycle(this.samples, current);
    if (continuesShortCycle || closesShortCycle) this.lastShortMovementMs = timestampMs;

    const first = this.samples[0];
    const observationMs = timestampMs - first.timestampMs;
    if (this.samples.length < MIN_SAMPLES || observationMs < MIN_OBSERVATION_MS) {
      const stableClosure = this.samples.length >= 3 && observationMs >= MIN_CLOSED_OBSERVATION_MS
        && this.samples.every((sample) => sample.opening <= MAX_STABLE_CLOSED_OPENING);
      this.state = stableClosure ? 'no-speech-motion' : 'unknown';
      return this.state;
    }

    let direction = 0;
    let extreme = first;
    let reversals = 0;
    let lastReversalMs = -Infinity;
    let reversalValley = Infinity;
    for (const sample of this.samples) {
      const change = sample.opening - extreme.opening;
      if (change * direction > 0) {
        extreme = sample;
        continue;
      }

      const peakOpening = Math.max(sample.opening, extreme.opening);
      const minChange = Math.max(
        MIN_OPENING_CHANGE,
        MIN_GAP_CHANGE_PX / Math.min(sample.width, extreme.width),
        MIN_RELATIVE_OPENING_CHANGE * peakOpening,
      );
      if (peakOpening < MIN_OPENING || Math.abs(change) < minChange) continue;

      if (direction !== 0) {
        // 只累计连续的反转，长时间保持同一口型后重新计数。
        if (sample.timestampMs - lastReversalMs > MAX_REVERSAL_GAP_MS) {
          reversals = 0;
          reversalValley = Infinity;
        }
        reversals++;
        reversalValley = Math.min(reversalValley, sample.opening, extreme.opening);
        lastReversalMs = sample.timestampMs;
      }
      direction = Math.sign(change);
      extreme = sample;
    }

    const reversalAge = timestampMs - lastReversalMs;
    if (reversals >= 3 && reversalAge <= RECENT_CONTINUOUS_MOVEMENT_MS) {
      this.state = 'normal-speech';
    } else if (timestampMs - this.lastOnsetMs <= RECENT_ONSET_MS
      || timestampMs - this.lastShortMovementMs <= RECENT_SHORT_CYCLE_MS
      || (reversals >= 2 && reversalAge <= RECENT_MOVEMENT_MS && reversalValley <= MAX_REVERSAL_VALLEY_OPENING)) {
      this.state = 'possible-speech';
    } else {
      this.state = 'no-speech-motion';
    }
    return this.state;
  }
}
