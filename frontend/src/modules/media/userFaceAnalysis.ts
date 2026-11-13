import type Human from '@vladmandic/human';
import type { ModelResultSample } from './modelResultLog.ts';
import { canClassifyExpression, VisualExpressionEstimator, type VisualExpression } from './visualExpression.ts';
import { VisualSpeechEstimator } from './visualSpeech.ts';
import type { VisualSpeechState } from './visualSpeech.ts';

export type UserExpressionLabel = VisualExpression['label'];

export type UserFaceAnalysisResult = {
  timestampMs: number;
  facePresent: boolean;
  expression: VisualExpression | null;
  speech: VisualSpeechState;
};

type UserFaceAnalysisOptions = {
  onResult: (result: UserFaceAnalysisResult) => void;
  onError: (error: Error) => void;
  onModelResult?: (sample: ModelResultSample) => void;
  modelBasePath?: string;
  /** 口型和表情投票使用的最近推理帧数，包含当前帧。 */
  stateWindowFrames?: number;
};

const FRAME_INTERVAL_MS = 80;
const STALE_VIDEO_MS = 500;
const DEFAULT_STATE_WINDOW_FRAMES = 5;

const EXPRESSION_INTERVAL_MS = 240;
const REQUIRED_MODELS = ['blazeface', 'facemesh', 'emotion'];

let detectorLoad: { modelBasePath: string; promise: Promise<Human> } | undefined;
let detectionInProgress = false;

async function loadDetector(modelBasePath: string): Promise<Human> {
  const { default: HumanDetector } = await import('@vladmandic/human');
  const detector = new HumanDetector({
    modelBasePath,
    backend: 'webgl',
    cacheModels: false,
    cacheSensitivity: 0,
    filter: { enabled: false, return: false },
    face: {
      enabled: true,
      detector: { maxDetected: 1, minConfidence: 0.5, skipFrames: 0, skipTime: 0 },
      mesh: { enabled: true, keepInvalid: true },
      emotion: { enabled: true, minConfidence: 0.1, skipFrames: 0, skipTime: 0 },
      attention: { enabled: false },
      iris: { enabled: false },
      description: { enabled: false },
      antispoof: { enabled: false },
      liveness: { enabled: false },
      gear: { enabled: false },
    },
    body: { enabled: false },
    hand: { enabled: false },
    object: { enabled: false },
    segmentation: { enabled: false },
    gesture: { enabled: false },
  });

  await detector.load();
  const loaded = new Set(detector.models.stats().modelStats.filter(({ loaded }) => loaded).map(({ name }) => name));
  if (REQUIRED_MODELS.some((name) => !loaded.has(name))) {
    throw new Error('用户人脸检测模型加载失败，请检查模型文件。');
  }
  return detector;
}

function getDetector(modelBasePath: string): Promise<Human> {
  if (detectorLoad?.modelBasePath === modelBasePath) return detectorLoad.promise;

  const promise = loadDetector(modelBasePath);
  detectorLoad = { modelBasePath, promise };
  void promise.catch(() => {
    if (detectorLoad?.promise === promise) detectorLoad = undefined;
  });
  return promise;
}

function mostFrequentState<T, Key>(frames: readonly T[], keyOf: (frame: T) => Key): T {
  const votes = new Map<Key, { count: number; latest: T }>();
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i];
    const key = keyOf(frame);
    const vote = votes.get(key);
    if (vote) vote.count++;
    else votes.set(key, { count: 1, latest: frame });
  }

  // 按最近出现顺序比较，票数相同时保留先遇到的状态。
  let winner = frames[frames.length - 1];
  let highestCount = 0;
  for (const { count, latest } of votes.values()) {
    if (count > highestCount) {
      winner = latest;
      highestCount = count;
    }
  }
  return winner;
}

export function startUserFaceAnalysis(video: HTMLVideoElement, options: UserFaceAnalysisOptions): () => void {
  const modelBasePath = new URL(options.modelBasePath ?? `${import.meta.env.BASE_URL}human-models/`, document.baseURI).href;
  const speech = new VisualSpeechEstimator();
  const expressions = new VisualExpressionEstimator();
  const requestedWindow = options.stateWindowFrames ?? DEFAULT_STATE_WINDOW_FRAMES;
  const windowFrames = Number.isSafeInteger(requestedWindow) && requestedWindow > 0
    ? requestedWindow : DEFAULT_STATE_WINDOW_FRAMES;
  const stateFrames: Pick<UserFaceAnalysisResult, 'speech' | 'expression'>[] = [];
  let lastExpressionAt = -Infinity;
  let stopped = false;
  let timer: number | undefined;
  let lastVideoTime: number | undefined;
  let lastFrameAt: number | undefined;
  let timelineVersion = 0;

  function resetAnalysis() {
    speech.reset();
    expressions.reset();
    stateFrames.length = 0;
    lastExpressionAt = -Infinity;
  }

  function stop() {
    stopped = true;
    window.clearTimeout(timer);
    video.removeEventListener('seeking', resetTimeline);
    resetAnalysis();
  }

  function resetTimeline() {
    timelineVersion++;
    lastVideoTime = undefined;
    lastFrameAt = undefined;
    resetAnalysis();
  }

  function videoIsReady() {
    return !video.paused && !video.ended && !video.seeking
      && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0;
  }

  async function detectFrame() {
    const startedAt = performance.now();
    try {
      if (!videoIsReady() || video.currentTime === lastVideoTime) {
        if (lastFrameAt !== undefined && startedAt - lastFrameAt >= STALE_VIDEO_MS) {
          resetAnalysis();
          lastFrameAt = undefined;
          options.onResult({ timestampMs: startedAt, facePresent: false, expression: null, speech: 'unknown' });
        }
        return;
      }
      if (detectionInProgress) return;

      detectionInProgress = true;
      try {
        const detector = await getDetector(modelBasePath);
        if (stopped || !videoIsReady()) return;

        const version = timelineVersion;
        const videoTime = video.currentTime;
        if (lastVideoTime !== undefined && videoTime < lastVideoTime) resetAnalysis();
        lastVideoTime = videoTime;
        const timestampMs = performance.now();
        if (lastFrameAt !== undefined && timestampMs - lastFrameAt >= STALE_VIDEO_MS) stateFrames.length = 0;
        const expressionDue = timestampMs - lastExpressionAt >= EXPRESSION_INTERVAL_MS;
        const result = await detector.detect(video, {
          face: { emotion: { enabled: expressionDue } },
        });
        const completedAtMs = performance.now();
        if (stopped) return;
        const currentFrame = version === timelineVersion && videoIsReady();
        options.onModelResult?.({
          humanVersion: detector.version,
          videoTimeMs: videoTime * 1000,
          startedAtMs: timestampMs,
          completedAtMs,
          timelineVersion: version,
          emotionEnabled: expressionDue,
          usedByApp: currentFrame && !result.error,
          result,
        });
        if (!currentFrame) return;
        if (result.error) throw new Error(result.error);

        const face = result.face[0];
        lastFrameAt = timestampMs;
        const expressionFace = canClassifyExpression(face) ? face : undefined;
        if (!expressionFace) lastExpressionAt = -Infinity;
        else if (expressionDue) lastExpressionAt = timestampMs;
        const speechState = speech.update(videoTime * 1000, face);
        const expression = expressions.update(timestampMs, expressionFace, expressionDue, speechState);
        if (!face) {
          stateFrames.length = 0;
          options.onResult({ timestampMs, facePresent: false, expression, speech: speechState });
          return;
        }
        stateFrames.push({ speech: speechState, expression });
        if (stateFrames.length > windowFrames) stateFrames.shift();
        options.onResult({
          timestampMs,
          facePresent: true,
          expression: mostFrequentState(stateFrames, (state) => state.expression?.label).expression,
          speech: mostFrequentState(stateFrames, (state) => state.speech).speech,
        });
      } finally {
        detectionInProgress = false;
      }
    } catch (error) {
      if (!stopped) {
        stop();
        options.onError(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      if (!stopped) {
        timer = window.setTimeout(detectFrame, Math.max(0, FRAME_INTERVAL_MS - (performance.now() - startedAt)));
      }
    }
  }

  video.addEventListener('seeking', resetTimeline);
  timer = window.setTimeout(detectFrame, 0);
  return stop;
}
