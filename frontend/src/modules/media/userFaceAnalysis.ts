import type Human from '@vladmandic/human';
import type { ModelResultSample } from './modelResultLog.ts';
import { canClassifyExpression, VisualExpressionEstimator, type VisualExpression } from './visualExpression.ts';
import { VisualSpeechEstimator } from './visualSpeech.ts';
import type { VisualSpeechState } from './visualSpeech.ts';

export type UserExpressionLabel = VisualExpression['label'];

/** 一次视频检测的结果，分别报告人脸在场、表情和说话口型状态。 */
export type UserFaceAnalysisResult = {
  /** 开始推理或清空旧结果时的 performance.now() 时间戳，单位为毫秒。 */
  timestampMs: number;
  facePresent: boolean;
  /** Human 分类有模型分数，关键点确认的表情没有分数。证据不足时返回 null。 */
  expression: VisualExpression | null;
  /** 根据视频中的唇部运动估计，不使用麦克风。 */
  speech: VisualSpeechState;
};

type UserFaceAnalysisOptions = {
  onResult: (result: UserFaceAnalysisResult) => void;
  onError: (error: Error) => void;
  onModelResult?: (sample: ModelResultSample) => void;
  /** 自定义模型目录。默认使用前端构建产物中的 human-models/。 */
  modelBasePath?: string;
};

// 推理循环的目标间隔。单次推理耗时较长时，实际间隔会随之增加。
const FRAME_INTERVAL_MS = 80;
// 已有结果且持续没有可用的新帧时，达到此时长便清空旧结果。
const STALE_VIDEO_MS = 500;

// 表情模型的最短调度间隔，几何线索随面部网格更新。
const EXPRESSION_INTERVAL_MS = 240;
// 分别用于定位人脸、提取面部关键点和分类表情。
const REQUIRED_MODELS = ['blazeface', 'facemesh', 'emotion'];

// 按模型目录复用加载 Promise、模型权重和 WebGL 后端。
let detectorLoad: { modelBasePath: string; promise: Promise<Human> } | undefined;
// 多个检测会话共用推理锁，避免同时调用 Human。
let detectionInProgress = false;

async function loadDetector(modelBasePath: string): Promise<Human> {
  // 第一次启用检测时才加载 Human，只开启单人脸检测、面部网格和表情分类。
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
      // 网格质量不足时仍保留人脸结果，表情和唇部判断各自检查所需的质量条件。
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
  // 用加载统计确认三个必需模型均已就绪。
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
    // 清除本次失败的缓存，让下次启动可以重新加载。
    if (detectorLoad?.promise === promise) detectorLoad = undefined;
  });
  return promise;
}

/** 分析调用方提供的视频画面，返回停止本次检测并清理监听器的函数。 */
export function startUserFaceAnalysis(video: HTMLVideoElement, options: UserFaceAnalysisOptions): () => void {
  const modelBasePath = new URL(options.modelBasePath ?? `${import.meta.env.BASE_URL}human-models/`, document.baseURI).href;
  const speech = new VisualSpeechEstimator();
  const expressions = new VisualExpressionEstimator();
  let lastExpressionAt = -Infinity;
  let stopped = false;
  let timer: number | undefined;
  let lastVideoTime: number | undefined;
  let lastFrameAt: number | undefined;
  // 拖动播放进度会更新此版本，用于丢弃拖动前尚未完成的推理结果。
  let timelineVersion = 0;

  //功能函数
  function resetAnalysis() {
    speech.reset();
    expressions.reset();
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
      // 跳过未就绪或已经取样的画面。画面持续停滞时只上报一次清空结果。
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
        // 人脸和关键点按检测循环更新，表情分类按较长的间隔运行。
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
        // 唇部运动用视频时间计算，拖动进度后会重新积累样本。
        const speechState = speech.update(videoTime * 1000, face);
        options.onResult({
          timestampMs,
          facePresent: !!face,
          expression: expressions.update(timestampMs, expressionFace, expressionDue, speechState),
          speech: speechState,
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
        // 等本次异步推理结束再调度下一次，并从目标间隔中扣除已用时间。
        timer = window.setTimeout(detectFrame, Math.max(0, FRAME_INTERVAL_MS - (performance.now() - startedAt)));
      }
    }
  }

  video.addEventListener('seeking', resetTimeline);
  timer = window.setTimeout(detectFrame, 0);
  return stop;
}
