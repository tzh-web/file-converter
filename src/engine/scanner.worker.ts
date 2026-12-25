/// <reference lib="webworker" />

import {
  detectDocumentQuadFromRgba,
  warpAndEnhanceCpu,
  type QuadDetectionResult,
  type ScanEnhanceSettings,
  type ScanQuad,
} from './scannerMath';

export interface ScannerDetectRequest {
  type: 'detect-quad';
  jobId: number;
  rgbaBuffer: ArrayBuffer;
  width: number;
  height: number;
}

export interface ScannerProcessCpuRequest {
  type: 'process-cpu';
  jobId: number;
  rgbaBuffer: ArrayBuffer;
  width: number;
  height: number;
  quad: ScanQuad;
  settings: ScanEnhanceSettings;
  maxOutputEdge: number;
}

export type ScannerWorkerRequest = ScannerDetectRequest | ScannerProcessCpuRequest;

export interface ScannerDetectResponse {
  type: 'detect-quad-result';
  jobId: number;
  result: QuadDetectionResult;
}

export interface ScannerProcessCpuResponse {
  type: 'process-cpu-result';
  jobId: number;
  rgbaBuffer: ArrayBuffer;
  width: number;
  height: number;
}

export interface ScannerErrorResponse {
  type: 'error';
  jobId: number;
  error: string;
}

export type ScannerWorkerResponse =
  | ScannerDetectResponse
  | ScannerProcessCpuResponse
  | ScannerErrorResponse;

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

workerScope.onmessage = (event: MessageEvent<ScannerWorkerRequest>) => {
  const req = event.data;
  try {
    if (req.type === 'detect-quad') {
      const rgba = new Uint8ClampedArray(req.rgbaBuffer);
      const result = detectDocumentQuadFromRgba(rgba, req.width, req.height);
      const resp: ScannerDetectResponse = {
        type: 'detect-quad-result',
        jobId: req.jobId,
        result,
      };
      workerScope.postMessage(resp);
      return;
    }

    if (req.type === 'process-cpu') {
      const srcRgba = new Uint8ClampedArray(req.rgbaBuffer);
      const out = warpAndEnhanceCpu(
        srcRgba,
        req.width,
        req.height,
        req.quad,
        req.settings,
        req.maxOutputEdge,
      );
      const buffer = out.rgba.buffer.slice(
        out.rgba.byteOffset,
        out.rgba.byteOffset + out.rgba.byteLength,
      ) as ArrayBuffer;
      const resp: ScannerProcessCpuResponse = {
        type: 'process-cpu-result',
        jobId: req.jobId,
        rgbaBuffer: buffer,
        width: out.width,
        height: out.height,
      };
      workerScope.postMessage(resp, [buffer]);
    }
  } catch (err) {
    const resp: ScannerErrorResponse = {
      type: 'error',
      jobId: req.jobId,
      error: err instanceof Error ? err.message : 'Scanner worker operation failed.',
    };
    workerScope.postMessage(resp);
  }
};
