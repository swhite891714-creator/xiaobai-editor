// 語音辨識（Whisper，在瀏覽器裡執行，不上傳任何檔案）
import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1';

let asr = null, cur = '';

async function hasGPU() {
  try { if (navigator.gpu) return !!(await navigator.gpu.requestAdapter()); } catch (e) {}
  return false;
}

async function load(model) {
  const progress_callback = p => self.postMessage({ type: 'progress', p });
  if (await hasGPU()) {
    try {
      self.postMessage({ type: 'status', text: '載入模型中（GPU 加速）…' });
      return await pipeline('automatic-speech-recognition', model, {
        device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, progress_callback
      });
    } catch (e) {
      self.postMessage({ type: 'status', text: 'GPU 加速失敗，改用 CPU…' });
    }
  }
  self.postMessage({ type: 'status', text: '載入模型中（CPU）…' });
  return await pipeline('automatic-speech-recognition', model, { device: 'wasm', dtype: 'q8', progress_callback });
}

self.onmessage = async e => {
  const { type, audio, model, language } = e.data;
  if (type !== 'run') return;
  try {
    if (!asr || cur !== model) { asr = await load(model); cur = model; }
    self.postMessage({ type: 'status', text: '辨識中…' });
    const opts = { task: 'transcribe', return_timestamps: true, chunk_length_s: 30, stride_length_s: 5 };
    if (language) opts.language = language;
    const out = await asr(audio, opts);
    self.postMessage({ type: 'done', chunks: out.chunks || [], text: out.text || '' });
  } catch (err) {
    self.postMessage({ type: 'error', message: (err && err.message) || String(err) });
  }
};
