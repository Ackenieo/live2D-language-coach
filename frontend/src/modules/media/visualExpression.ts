import type { Emotion, FaceResult } from '@vladmandic/human';
import type { VisualSpeechState } from './visualSpeech.ts';

type ModelExpression = { label: Emotion; confidence: number };
type MouthShape = 'smile' | 'downturned' | 'relaxed';
type MouthObservation = MouthShape | 'subtle-smile';
export type VisualExpression = ModelExpression | { label: 'happy' | 'frown' | 'neutral'; confidence: null };

const MIN_FACE_WIDTH_PX = 72;
const MIN_MODEL_SCORE = 0.30;
const MIN_MODEL_MARGIN = 0.50;
const MIN_SUPPORTED_NEUTRAL_SCORE = 0.45;
const MIN_SUPPORTED_NEUTRAL_MARGIN = 0.15;
const MAX_EVIDENCE_GAP_MS = 750;
const MIN_SHAPE_OBSERVATION_MS = 75;
const MIN_SUBTLE_SMILE_OBSERVATION_MS = 220;
const MIN_RELAXED_OBSERVATION_MS = 240;
const MAX_SHAPE_POSE = Math.PI / 7;
const MAX_FROWN_POSE = 0.30;
const MAX_RELAXED_POSE = 0.25;

export function canClassifyExpression(face: FaceResult | undefined): face is FaceResult {
  if (!face) return false;
  const { yaw = 0, pitch = 0 } = face.rotation?.angle ?? {};
  return face.box[2] >= MIN_FACE_WIDTH_PX && face.faceScore >= 0.6
    && Math.abs(yaw) <= Math.PI / 4 && Math.abs(pitch) <= Math.PI / 4;
}

function readMouthShape(face: FaceResult, speech: VisualSpeechState): MouthObservation | undefined {
  const { yaw = 0, pitch = 0 } = face.rotation?.angle ?? {};
  const pose = Math.max(Math.abs(yaw), Math.abs(pitch));
  if (pose > MAX_SHAPE_POSE) return undefined;

  // Human FaceMesh outer eye corners, outer mouth corners, and inner lip centers.
  const leftEye = face.mesh?.[33];
  const rightEye = face.mesh[263];
  const leftCorner = face.mesh[61];
  const rightCorner = face.mesh[291];
  const upperLip = face.mesh[13];
  const lowerLip = face.mesh[14];
  if (!leftEye || !rightEye || !leftCorner || !rightCorner || !upperLip || !lowerLip) return undefined;

  const eyeX = rightEye[0] - leftEye[0];
  const eyeY = rightEye[1] - leftEye[1];
  const eyeSpan = Math.hypot(eyeX, eyeY);
  if (!Number.isFinite(eyeSpan) || eyeSpan < 16 || eyeX === 0) return undefined;

  // Project onto the axis perpendicular to the eye line to compensate for head roll.
  const vertical = (x: number, y: number) => (eyeX * y - eyeY * x) * Math.sign(eyeX) / (eyeSpan * eyeSpan);
  const centerX = (upperLip[0] + lowerLip[0]) / 2;
  const centerY = (upperLip[1] + lowerLip[1]) / 2;
  const leftLift = vertical(centerX - leftCorner[0], centerY - leftCorner[1]);
  const rightLift = vertical(centerX - rightCorner[0], centerY - rightCorner[1]);
  const width = Math.hypot(rightCorner[0] - leftCorner[0], rightCorner[1] - leftCorner[1]) / eyeSpan;
  const opening = Math.abs(vertical(lowerLip[0] - upperLip[0], lowerLip[1] - upperLip[1]));
  if (!Number.isFinite(width) || width <= 0) return undefined;
  const lowerCornerLift = Math.min(leftLift, rightLift);
  const higherCornerLift = Math.max(leftLift, rightLift);
  const meanCornerLift = (leftLift + rightLift) / 2;

  if (width >= 0.68 && lowerCornerLift >= 0.045) return 'smile';
  if (speech === 'no-speech-motion' && width >= 0.60 && lowerCornerLift >= 0.025) return 'subtle-smile';

  const speaking = speech === 'possible-speech' || speech === 'normal-speech';
  const relativeHeight = (lower: typeof leftEye, upper: typeof leftEye) => vertical(lower[0] - upper[0], lower[1] - upper[1]);
  if (!speaking && pose <= MAX_FROWN_POSE && opening <= 0.025 * width
    && higherCornerLift < 0 && meanCornerLift <= -0.02 * width
    && hasRaisedInnerBrows(face.mesh, relativeHeight)) {
    return 'downturned';
  }

  // A relaxed shape needs a near-frontal view and roughly level, symmetric corners.
  const maxRelaxedOpening = speaking ? 0.17 : 0.10;
  if (pose <= MAX_RELAXED_POSE && width >= 0.42 && width <= 0.66 && opening <= maxRelaxedOpening * width
    && meanCornerLift >= -0.07 * width && meanCornerLift <= 0.045 * width
    && higherCornerLift - lowerCornerLift <= 0.045) {
    return 'relaxed';
  }
  return undefined;
}

function hasRaisedInnerBrows(
  mesh: FaceResult['mesh'],
  relativeHeight: (lower: FaceResult['mesh'][number], upper: FaceResult['mesh'][number]) => number,
): boolean {
  // Corroborate the closed, lowered mouth corners with raised inner brows.
  const innerBrowLeft = mesh[107];
  const innerBrowRight = mesh[336];
  const outerBrowLeft = mesh[70];
  const outerBrowRight = mesh[300];
  const innerEyeLeft = mesh[133];
  const innerEyeRight = mesh[362];
  const noseBase = mesh[2];
  const outerUpperLip = mesh[0];
  if (!innerBrowLeft || !innerBrowRight || !outerBrowLeft || !outerBrowRight
    || !innerEyeLeft || !innerEyeRight || !noseBase || !outerUpperLip) return false;
  const browHeight = Math.min(relativeHeight(innerEyeLeft, innerBrowLeft), relativeHeight(innerEyeRight, innerBrowRight));
  const innerBrowLift = (relativeHeight(outerBrowLeft, innerBrowLeft) + relativeHeight(outerBrowRight, innerBrowRight)) / 2;
  return browHeight >= 0.27 && innerBrowLift >= 0.095 && relativeHeight(outerUpperLip, noseBase) >= 0.17;
}

export class VisualExpressionEstimator {
  private lastFrameAt = -Infinity;
  private shape: MouthShape | undefined;
  private shapeSince = Infinity;
  private shapeConfirmed = false;
  private previousModel: ModelExpression | null = null;
  private modelExpression: ModelExpression | null = null;
  private lastModelAt = -Infinity;

  reset(): void {
    this.lastFrameAt = -Infinity;
    this.shape = undefined;
    this.shapeSince = Infinity;
    this.shapeConfirmed = false;
    this.previousModel = null;
    this.modelExpression = null;
    this.lastModelAt = -Infinity;
  }

  update(timestampMs: number, face: FaceResult | undefined, modelUpdated: boolean, speech: VisualSpeechState): VisualExpression | null {
    if (!face || !Number.isFinite(timestampMs)) {
      this.reset();
      return null;
    }
    if (timestampMs < this.lastFrameAt || timestampMs - this.lastFrameAt > MAX_EVIDENCE_GAP_MS) this.reset();
    this.lastFrameAt = timestampMs;
    const speaking = speech === 'possible-speech' || speech === 'normal-speech';
    const observation = readMouthShape(face, speech);
    const shape = observation === 'subtle-smile' ? 'smile' : observation;
    if (shape !== this.shape) {
      this.shape = shape;
      this.shapeSince = timestampMs;
      this.shapeConfirmed = false;
    }
    const minObservationMs = observation === 'subtle-smile' ? MIN_SUBTLE_SMILE_OBSERVATION_MS
      : observation === 'relaxed' ? MIN_RELAXED_OBSERVATION_MS : MIN_SHAPE_OBSERVATION_MS;
    if (shape && timestampMs - this.shapeSince >= minObservationMs) this.shapeConfirmed = true;

    if (speaking) {
      // Articulation alone can make the model report a non-neutral expression.
      if (this.previousModel?.label !== 'neutral') this.previousModel = null;
      if (this.modelExpression?.label !== 'neutral') this.modelExpression = null;
    }
    const modelIsRecent = timestampMs - this.lastModelAt <= MAX_EVIDENCE_GAP_MS;
    if (modelUpdated) {
      const [best, runnerUp] = face.emotion ?? [];
      const neutralHasShapeSupport = best?.emotion === 'neutral' && shape === 'relaxed' && this.shapeConfirmed;
      const minScore = neutralHasShapeSupport ? MIN_SUPPORTED_NEUTRAL_SCORE : MIN_MODEL_SCORE;
      const minMargin = neutralHasShapeSupport ? MIN_SUPPORTED_NEUTRAL_MARGIN : MIN_MODEL_MARGIN;
      const candidate = best && (!speaking || best.emotion === 'neutral') && best.score >= minScore
        && best.score - (runnerUp?.score ?? 0) >= minMargin
        ? { label: best.emotion, confidence: best.score } : null;
      this.modelExpression = modelIsRecent && candidate && candidate.label === this.previousModel?.label ? candidate : null;
      this.previousModel = candidate;

      this.lastModelAt = timestampMs;
    } else if (!modelIsRecent) {
      this.modelExpression = null;
    }

    if (shape === 'smile' || shape === 'downturned') {
      if (this.shapeConfirmed) return { label: shape === 'smile' ? 'happy' : 'frown', confidence: null };
      return this.modelExpression?.label === 'neutral' ? null : this.modelExpression;
    }
    if (!this.modelExpression && shape === 'relaxed' && this.shapeConfirmed) return { label: 'neutral', confidence: null };
    return this.modelExpression;
  }
}
