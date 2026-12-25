import { scannerWorkerClient } from './scannerClient';
import {
  SCAN_FILTER_META,
  computeRectifiedDimensions,
  solveNormalizedHomography,
  type ScanEnhanceSettings,
  type ScanQuad,
} from './scannerMath';

const VERT_FBO = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const VERT_SCREEN = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  // Flip Y when writing to the default WebGL framebuffer so document TL (0,0) renders at canvas top-left
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAG_WARP = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_srcTex;
uniform vec3 u_hRow0;
uniform vec3 u_hRow1;
uniform vec3 u_hRow2;
out vec4 outColor;
void main() {
  vec3 p = vec3(v_uv, 1.0);
  float w = dot(u_hRow2, p);
  vec2 srcUv = vec2(dot(u_hRow0, p), dot(u_hRow1, p)) / max(w, 1e-6);
  srcUv = clamp(srcUv, vec2(0.0), vec2(1.0));
  vec3 rgb = texture(u_srcTex, srcUv).rgb;
  outColor = vec4(rgb, 1.0);
}
`;

const FRAG_ILLUM_H = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_texelX;
out vec4 outColor;

float lumOf(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  const float w0 = 0.118;
  const float w1 = 0.114;
  const float w2 = 0.104;
  const float w3 = 0.088;
  const float w4 = 0.068;
  const float w5 = 0.049;
  const float w6 = 0.032;

  float acc = 0.0;
  float wSum = 0.0;

  float weights[13] = float[13](w6, w5, w4, w3, w2, w1, w0, w1, w2, w3, w4, w5, w6);
  for (int i = -6; i <= 6; i++) {
    float off = float(i) * 2.0 * u_texelX;
    float a = lumOf(texture(u_tex, clamp(v_uv + vec2(off, 0.0), 0.0, 1.0)).rgb);
    float b = lumOf(texture(u_tex, clamp(v_uv + vec2(off + u_texelX, 0.0), 0.0, 1.0)).rgb);
    float w = weights[i + 6];
    acc += max(a, b) * w;
    wSum += w;
  }
  float val = acc / max(wSum, 1e-4);
  outColor = vec4(val, val, val, 1.0);
}
`;

const FRAG_ILLUM_V = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_texelY;
out vec4 outColor;

void main() {
  const float w0 = 0.118;
  const float w1 = 0.114;
  const float w2 = 0.104;
  const float w3 = 0.088;
  const float w4 = 0.068;
  const float w5 = 0.049;
  const float w6 = 0.032;

  float acc = 0.0;
  float wSum = 0.0;

  float weights[13] = float[13](w6, w5, w4, w3, w2, w1, w0, w1, w2, w3, w4, w5, w6);
  for (int i = -6; i <= 6; i++) {
    float off = float(i) * 2.0 * u_texelY;
    float a = texture(u_tex, clamp(v_uv + vec2(0.0, off), 0.0, 1.0)).r;
    float b = texture(u_tex, clamp(v_uv + vec2(0.0, off + u_texelY), 0.0, 1.0)).r;
    float w = weights[i + 6];
    acc += max(a, b) * w;
    wSum += w;
  }
  float val = max(0.12, acc / max(wSum, 1e-4));
  outColor = vec4(val, val, val, 1.0);
}
`;

const FRAG_ENHANCE = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_warpedTex;
uniform sampler2D u_illumTex;
uniform vec2 u_texelSize;
uniform int u_filterMode;
uniform float u_contrast;
uniform float u_brightness;
uniform float u_sharpen;
uniform int u_compareOriginal;
out vec4 outColor;

float lumOf(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  vec3 center = texture(u_warpedTex, v_uv).rgb;
  if (u_compareOriginal == 1) {
    outColor = vec4(center, 1.0);
    return;
  }

  vec3 rgb = center;
  float sharpGain = clamp(u_sharpen / 100.0, 0.0, 1.0) * 1.15;
  if (sharpGain > 0.001) {
    vec3 n = texture(u_warpedTex, clamp(v_uv + vec2(0.0, -u_texelSize.y), 0.0, 1.0)).rgb;
    vec3 s = texture(u_warpedTex, clamp(v_uv + vec2(0.0, u_texelSize.y), 0.0, 1.0)).rgb;
    vec3 w = texture(u_warpedTex, clamp(v_uv + vec2(-u_texelSize.x, 0.0), 0.0, 1.0)).rgb;
    vec3 e = texture(u_warpedTex, clamp(v_uv + vec2(u_texelSize.x, 0.0), 0.0, 1.0)).rgb;
    vec3 avg = 0.25 * (n + s + w + e);
    rgb = clamp(center + sharpGain * (center - avg), 0.0, 1.0);
  }

  if (u_filterMode != 0) {
    float bgLum = max(0.14, texture(u_illumTex, v_uv).r);
    float gain = min(3.2, 0.985 / bgLum);

    if (u_filterMode == 1) {
      // Lighten / Docs
      float softGain = 1.0 + (gain - 1.0) * 0.78;
      rgb = clamp(rgb * softGain, 0.0, 1.0);
      rgb = clamp((rgb - 0.5) * 1.12 + 0.535, 0.0, 1.0);
    } else if (u_filterMode == 2) {
      // Magic Color
      rgb = clamp(rgb * gain, 0.0, 1.0);
      float lumN = lumOf(rgb);
      float cMax = max(max(rgb.r, rgb.g), rgb.b);
      float cMin = min(min(rgb.r, rgb.g), rgb.b);
      float chroma = cMax - cMin;
      float paperPush = smoothstep(0.76, 0.93, lumN) * (1.0 - smoothstep(0.08, 0.22, chroma));
      rgb = mix(rgb, vec3(1.0), paperPush * 0.85);
      rgb = clamp((rgb - 0.48) * 1.24 + 0.51, 0.0, 1.0);
      float l2 = lumOf(rgb);
      rgb = clamp(vec3(l2) + (rgb - vec3(l2)) * 1.22, 0.0, 1.0);
    } else if (u_filterMode == 3) {
      // Grayscale
      float lum = clamp(lumOf(rgb) * gain, 0.0, 1.0);
      float g = clamp((lum - 0.5) * 1.38 + 0.57, 0.0, 1.0);
      rgb = vec3(g);
    } else if (u_filterMode == 4) {
      // Crisp B&W adaptive thresholding
      float lum = lumOf(rgb);
      float rel = lum / bgLum;
      float thresh = clamp(0.84 - u_brightness * 0.002 + u_contrast * 0.001, 0.62, 0.96);
      float whiteGuard = clamp(0.88 - u_brightness * 0.0014, 0.72, 0.97);
      float val = 1.0;
      if (lum < whiteGuard) {
        val = smoothstep(thresh - 0.045, thresh + 0.045, rel);
      }
      rgb = vec3(val);
    } else if (u_filterMode == 5) {
      // Ink Saver
      float lum = clamp(lumOf(rgb) * gain, 0.0, 1.0);
      vec3 norm = clamp(rgb * gain, 0.0, 1.0);
      float push = smoothstep(0.62, 0.88, lum);
      rgb = clamp((mix(vec3(lum), norm, 0.65) - 0.44) * 1.48 + 0.56, 0.0, 1.0);
      rgb = mix(rgb, vec3(1.0), push);
    }
  }

  if (u_filterMode != 4 && (u_contrast != 0.0 || u_brightness != 0.0)) {
    float cScaled = clamp(u_contrast * 1.8, -120.0, 120.0);
    float cFactor = (259.0 * (cScaled + 255.0)) / (255.0 * (259.0 - cScaled));
    float bOffset = (u_brightness * 1.6) / 255.0;
    rgb = clamp(cFactor * (rgb - 0.5) + 0.5 + bOffset, 0.0, 1.0);
  }

  outColor = vec4(rgb, 1.0);
}
`;

interface FboTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Failed to allocate WebGL2 shader.');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) || 'Unknown shader compile error';
    gl.deleteShader(shader);
    throw new Error(info);
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vertSrc: string,
  fragSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('Failed to allocate WebGL2 program.');
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) || 'Unknown program link error';
    gl.deleteProgram(prog);
    throw new Error(info);
  }
  return prog;
}

/**
 * Multi-pass WebGL2 GPU renderer for instant interactive CamScanner perspective warp,
 * morphological-Gaussian shadow removal, 5-tap unsharp mask, and 6 scan filters,
 * with transparent automatic fallback to `scannerWorkerClient.processPageCpu`.
 */
export class ScannerGpuRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private unavailable = false;
  private maxTexSize = 4096;

  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;

  private progWarp: WebGLProgram | null = null;
  private progIllumH: WebGLProgram | null = null;
  private progIllumV: WebGLProgram | null = null;
  private progEnhance: WebGLProgram | null = null;

  private srcTex: WebGLTexture | null = null;
  private cachedSourceCanvas: HTMLCanvasElement | null = null;
  private cachedSourceRev = -1;

  private fboWarped: FboTarget | null = null;
  private fboIllumH: FboTarget | null = null;
  private fboIllumV: FboTarget | null = null;

  private init(): boolean {
    if (this.unavailable) return false;
    if (this.gl) return true;

    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2', {
        premultipliedAlpha: false,
        preserveDrawingBuffer: true,
        antialias: false,
      });
      if (!gl) {
        this.unavailable = true;
        return false;
      }

      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        this.teardownResources();
        this.gl = null;
      });

      this.maxTexSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096;

      this.progWarp = linkProgram(gl, VERT_FBO, FRAG_WARP);
      this.progIllumH = linkProgram(gl, VERT_FBO, FRAG_ILLUM_H);
      this.progIllumV = linkProgram(gl, VERT_FBO, FRAG_ILLUM_V);
      this.progEnhance = linkProgram(gl, VERT_SCREEN, FRAG_ENHANCE);

      this.vao = gl.createVertexArray();
      this.vbo = gl.createBuffer();
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW,
      );

      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);

      // Ensure attribute location 0 maps to a_pos on all programs
      for (const prog of [this.progWarp, this.progIllumH, this.progIllumV, this.progEnhance]) {
        const loc = gl.getAttribLocation(prog, 'a_pos');
        if (loc !== 0 && loc >= 0) {
          gl.bindVertexArray(this.vao);
          gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
          gl.bindVertexArray(null);
        }
      }

      this.srcTex = this.createLinearTexture(gl);
      this.canvas = canvas;
      this.gl = gl;
      return true;
    } catch {
      this.teardownResources();
      this.gl = null;
      this.unavailable = true;
      return false;
    }
  }

  isAvailable(): boolean {
    return this.init();
  }

  private createLinearTexture(gl: WebGL2RenderingContext): WebGLTexture {
    const tex = gl.createTexture();
    if (!tex) throw new Error('Failed to create WebGL2 texture.');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private ensureFbo(
    gl: WebGL2RenderingContext,
    existing: FboTarget | null,
    width: number,
    height: number,
  ): FboTarget {
    if (existing && existing.width === width && existing.height === height) {
      return existing;
    }
    if (existing) {
      gl.deleteFramebuffer(existing.fbo);
      gl.deleteTexture(existing.tex);
    }

    const tex = this.createLinearTexture(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    const fbo = gl.createFramebuffer();
    if (!fbo) {
      gl.deleteTexture(tex);
      throw new Error('Failed to create WebGL2 framebuffer.');
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      throw new Error(`WebGL2 framebuffer incomplete: ${status}`);
    }

    return { fbo, tex, width, height };
  }

  private uploadSourceTexture(
    gl: WebGL2RenderingContext,
    sourceCanvas: HTMLCanvasElement,
    sourceRev: number,
  ): void {
    if (
      this.cachedSourceCanvas === sourceCanvas &&
      this.cachedSourceRev === sourceRev &&
      this.srcTex
    ) {
      return;
    }
    if (!this.srcTex) {
      this.srcTex = this.createLinearTexture(gl);
    }

    let uploadTarget: HTMLCanvasElement = sourceCanvas;
    let tempCanvas: HTMLCanvasElement | null = null;
    if (Math.max(sourceCanvas.width, sourceCanvas.height) > this.maxTexSize) {
      const scale = this.maxTexSize / Math.max(sourceCanvas.width, sourceCanvas.height);
      tempCanvas = document.createElement('canvas');
      tempCanvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
      tempCanvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));
      const tctx = tempCanvas.getContext('2d');
      if (tctx) {
        tctx.drawImage(sourceCanvas, 0, 0, tempCanvas.width, tempCanvas.height);
        uploadTarget = tempCanvas;
      }
    }

    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, uploadTarget);

    if (tempCanvas) {
      tempCanvas.width = 0;
      tempCanvas.height = 0;
    }
    this.cachedSourceCanvas = sourceCanvas;
    this.cachedSourceRev = sourceRev;
  }

  private renderGpuSync(
    target2dCanvas: HTMLCanvasElement,
    sourceCanvas: HTMLCanvasElement,
    sourceRev: number,
    quad: ScanQuad,
    settings: ScanEnhanceSettings,
    maxOutputEdge: number,
    compareOriginal: boolean,
  ): { width: number; height: number } {
    const gl = this.gl!;
    const glCanvas = this.canvas!;

    const { width: outW, height: outH } = computeRectifiedDimensions(
      quad,
      sourceCanvas.width,
      sourceCanvas.height,
      settings.aspectPreset,
      maxOutputEdge,
    );
    const cappedEdge = Math.min(this.maxTexSize, Math.max(outW, outH));
    const scale = Math.max(outW, outH) > cappedEdge ? cappedEdge / Math.max(outW, outH) : 1;
    const renderW = Math.max(32, Math.round(outW * scale));
    const renderH = Math.max(32, Math.round(outH * scale));
    const bw = Math.max(4, Math.ceil(renderW / 4));
    const bh = Math.max(4, Math.ceil(renderH / 4));

    if (glCanvas.width !== renderW) glCanvas.width = renderW;
    if (glCanvas.height !== renderH) glCanvas.height = renderH;

    this.uploadSourceTexture(gl, sourceCanvas, sourceRev);

    this.fboWarped = this.ensureFbo(gl, this.fboWarped, renderW, renderH);
    this.fboIllumH = this.ensureFbo(gl, this.fboIllumH, bw, bh);
    this.fboIllumV = this.ensureFbo(gl, this.fboIllumV, bw, bh);

    const h = solveNormalizedHomography(quad);
    gl.bindVertexArray(this.vao);

    // Pass 1: Perspective warp -> fboWarped
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboWarped.fbo);
    gl.viewport(0, 0, renderW, renderH);
    gl.useProgram(this.progWarp!);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.uniform1i(gl.getUniformLocation(this.progWarp!, 'u_srcTex'), 0);
    gl.uniform3f(gl.getUniformLocation(this.progWarp!, 'u_hRow0'), h[0], h[1], h[2]);
    gl.uniform3f(gl.getUniformLocation(this.progWarp!, 'u_hRow1'), h[3], h[4], h[5]);
    gl.uniform3f(gl.getUniformLocation(this.progWarp!, 'u_hRow2'), h[6], h[7], h[8]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 2 & 3: Quarter-res morphological-biased separable Gaussian illumination
    if (!compareOriginal && settings.filter !== 'original') {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboIllumH.fbo);
      gl.viewport(0, 0, bw, bh);
      gl.useProgram(this.progIllumH!);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.fboWarped.tex);
      gl.uniform1i(gl.getUniformLocation(this.progIllumH!, 'u_tex'), 0);
      gl.uniform1f(gl.getUniformLocation(this.progIllumH!, 'u_texelX'), 1 / bw);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboIllumV.fbo);
      gl.viewport(0, 0, bw, bh);
      gl.useProgram(this.progIllumV!);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.fboIllumH.tex);
      gl.uniform1i(gl.getUniformLocation(this.progIllumV!, 'u_tex'), 0);
      gl.uniform1f(gl.getUniformLocation(this.progIllumV!, 'u_texelY'), 1 / bh);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // Pass 4: Unsharp mask + 6 CamScanner filters -> default framebuffer
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, renderW, renderH);
    gl.useProgram(this.progEnhance!);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fboWarped.tex);
    gl.uniform1i(gl.getUniformLocation(this.progEnhance!, 'u_warpedTex'), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.fboIllumV.tex);
    gl.uniform1i(gl.getUniformLocation(this.progEnhance!, 'u_illumTex'), 1);

    gl.uniform2f(gl.getUniformLocation(this.progEnhance!, 'u_texelSize'), 1 / renderW, 1 / renderH);
    gl.uniform1i(
      gl.getUniformLocation(this.progEnhance!, 'u_filterMode'),
      SCAN_FILTER_META[settings.filter].index,
    );
    gl.uniform1f(gl.getUniformLocation(this.progEnhance!, 'u_contrast'), settings.contrast);
    gl.uniform1f(gl.getUniformLocation(this.progEnhance!, 'u_brightness'), settings.brightness);
    gl.uniform1f(gl.getUniformLocation(this.progEnhance!, 'u_sharpen'), settings.sharpen);
    gl.uniform1i(
      gl.getUniformLocation(this.progEnhance!, 'u_compareOriginal'),
      compareOriginal ? 1 : 0,
    );
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);

    if (target2dCanvas.width !== renderW) target2dCanvas.width = renderW;
    if (target2dCanvas.height !== renderH) target2dCanvas.height = renderH;
    const ctx = target2dCanvas.getContext('2d');
    if (!ctx) throw new Error('Target 2D canvas context unavailable.');
    ctx.drawImage(glCanvas, 0, 0, renderW, renderH);

    return { width: renderW, height: renderH };
  }

  async renderToCanvas(
    target2dCanvas: HTMLCanvasElement,
    sourceCanvas: HTMLCanvasElement,
    sourceRev: number,
    quad: ScanQuad,
    settings: ScanEnhanceSettings,
    maxOutputEdge: number,
    compareOriginal = false,
  ): Promise<{ width: number; height: number }> {
    if (this.init()) {
      try {
        return this.renderGpuSync(
          target2dCanvas,
          sourceCanvas,
          sourceRev,
          quad,
          settings,
          maxOutputEdge,
          compareOriginal,
        );
      } catch {
        this.teardownResources();
        this.gl = null;
        this.unavailable = true;
      }
    }

    // Seamless CPU Worker fallback
    const effectiveSettings: ScanEnhanceSettings = compareOriginal
      ? { ...settings, filter: 'original', contrast: 0, brightness: 0, sharpen: 0 }
      : settings;
    const imageData = await scannerWorkerClient.processPageCpu(
      sourceCanvas,
      quad,
      effectiveSettings,
      maxOutputEdge,
    );
    if (target2dCanvas.width !== imageData.width) target2dCanvas.width = imageData.width;
    if (target2dCanvas.height !== imageData.height) target2dCanvas.height = imageData.height;
    const ctx = target2dCanvas.getContext('2d');
    if (!ctx) throw new Error('Target 2D canvas context unavailable.');
    ctx.putImageData(imageData, 0, 0);
    return { width: imageData.width, height: imageData.height };
  }

  invalidateSource(): void {
    this.cachedSourceCanvas = null;
    this.cachedSourceRev = -1;
  }

  private teardownResources(): void {
    const gl = this.gl;
    if (gl) {
      if (this.fboWarped) {
        gl.deleteFramebuffer(this.fboWarped.fbo);
        gl.deleteTexture(this.fboWarped.tex);
      }
      if (this.fboIllumH) {
        gl.deleteFramebuffer(this.fboIllumH.fbo);
        gl.deleteTexture(this.fboIllumH.tex);
      }
      if (this.fboIllumV) {
        gl.deleteFramebuffer(this.fboIllumV.fbo);
        gl.deleteTexture(this.fboIllumV.tex);
      }
      if (this.srcTex) gl.deleteTexture(this.srcTex);
      if (this.vao) gl.deleteVertexArray(this.vao);
      if (this.vbo) gl.deleteBuffer(this.vbo);
      if (this.progWarp) gl.deleteProgram(this.progWarp);
      if (this.progIllumH) gl.deleteProgram(this.progIllumH);
      if (this.progIllumV) gl.deleteProgram(this.progIllumV);
      if (this.progEnhance) gl.deleteProgram(this.progEnhance);
    }
    this.fboWarped = null;
    this.fboIllumH = null;
    this.fboIllumV = null;
    this.srcTex = null;
    this.vao = null;
    this.vbo = null;
    this.progWarp = null;
    this.progIllumH = null;
    this.progIllumV = null;
    this.progEnhance = null;
    this.cachedSourceCanvas = null;
    this.cachedSourceRev = -1;
  }

  dispose(): void {
    this.teardownResources();
    if (this.canvas) {
      this.canvas.width = 0;
      this.canvas.height = 0;
      this.canvas = null;
    }
    this.gl = null;
  }
}

export const scannerGpuRenderer = new ScannerGpuRenderer();
