// =====================================================================
// Voz: reconocimiento (STT) y síntesis (TTS)
//
// Motores de reconocimiento:
//   native    → app de iPhone (Capacitor): reconocimiento de Apple, gratis
//   webspeech → navegador Chrome/Edge en el PC, gratis
//   whisper   → graba audio y lo transcribe el backend (de pago, más literal)
// TTS: voz natural de Azure (vía backend) y, si falla, voces del sistema
//      (nativas de iOS en la app; speechSynthesis en el navegador).
// =====================================================================
import * as api from "./tutor.js";
import { toast } from "./ui.js";

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

export const isNative = Boolean(window.Capacitor?.isNativePlatform?.());
const plugin = (name) => window.Capacitor?.Plugins?.[name];

export const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** Motor según preferencia y dispositivo. */
export function pickEngine(pref = "auto") {
  if (pref === "whisper") return "whisper";
  if (isNative && plugin("SpeechRecognition")) return "native";
  if (pref === "webspeech" && SR) return "webspeech";
  if (!SR || isIOS) return "whisper";
  return "webspeech";
}

export const engineLabel = (e) => ({ native: "iPhone (Apple)", webspeech: "navegador", whisper: "Whisper" }[e] ?? e);

// =====================================================================
// RECONOCIMIENTO: interfaz común  start() / stop() → texto / abort()
// =====================================================================

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const START_OPTS = { language: "en-US", maxResults: 1, partialResults: true, popup: false };

/**
 * App nativa: plugin @capacitor-community/speech-recognition
 * El plugin rechaza start() con "Ongoing speech recognition" si el motor de audio
 * sigue en marcha (p. ej. si soltaste el botón mientras aún arrancaba). Por eso:
 *  - stop()/abort() esperan a que termine de arrancar antes de parar,
 *  - start() comprueba que el motor esté parado y, si no, lo para y reintenta.
 */
class NativeListener {
  constructor(onInterim, lang = "en") {
    this.onInterim = onInterim;
    this.opts = { ...START_OPTS, language: lang === "es" ? "es-ES" : "en-US" };
    this.sr = plugin("SpeechRecognition");
    this.text = "";
    this.handle = null;
    this.permOk = false;
    this.starting = null; // promesa del arranque en curso
  }

  /** Para el motor si seguía encendido (hasta ~1,5 s). */
  async ensureIdle() {
    for (let i = 0; i < 6; i++) {
      let listening = false;
      try { listening = (await this.sr.isListening()).listening; } catch { /* ignore */ }
      if (!listening) return;
      try { await this.sr.stop(); } catch { /* ignore */ }
      await sleep(250);
    }
  }

  start() {
    this.starting = this._start();
    return this.starting;
  }

  async _start() {
    if (!this.permOk) {
      const p = await this.sr.requestPermissions();
      if (p.speechRecognition !== "granted") throw new Error("Permite el micrófono y el reconocimiento de voz en Ajustes de iOS");
      this.permOk = true;
    }
    await this.ensureIdle();
    this.text = "";
    await this.handle?.remove?.();
    this.handle = await this.sr.addListener("partialResults", (d) => {
      const t = d?.matches?.[0];
      if (t) { this.text = t; this.onInterim?.(t); }
    });
    try {
      await this.sr.start(this.opts);
    } catch (e) {
      if (!/ongoing/i.test(e?.message ?? "")) throw e;
      // Seguía encendido: lo paramos y reintentamos una vez
      try { await this.sr.stop(); } catch { /* ignore */ }
      await sleep(500);
      await this.sr.start(this.opts);
    }
  }

  async stop() {
    try { await this.starting; } catch { /* el arranque falló: no hay nada que parar */ }
    try { await this.sr.stop(); } catch { /* ignore */ }
    await sleep(700); // espera el resultado final
    await this.handle?.remove?.();
    this.handle = null;
    return this.text.trim();
  }

  abort() {
    (async () => {
      try { await this.starting; } catch { /* ignore */ }
      try { await this.sr.stop(); } catch { /* ignore */ }
      await this.handle?.remove?.();
      this.handle = null;
    })();
  }

  release() { this.abort(); }
}

/** Navegador: Web Speech API */
class WebSpeechListener {
  constructor(onInterim, lang = "en") {
    this.onInterim = onInterim;
    this.rec = new SR();
    this.rec.lang = lang === "es" ? "es-ES" : "en-US";
    this.rec.continuous = true;
    this.rec.interimResults = true;
    this.finalText = ""; this.interim = ""; this.holding = false;

    this.rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) this.finalText += r[0].transcript + " ";
        else interim += r[0].transcript;
      }
      this.interim = interim;
      this.onInterim?.((this.finalText + interim).trim());
    };
    this.rec.onerror = (e) => { if (e.error === "not-allowed") this.error = "Permiso de micrófono denegado"; };
    this.rec.onend = () => {
      if (this.holding) { try { this.rec.start(); } catch { /* ignore */ } }
      else this._resolve?.((this.finalText + this.interim).trim());
    };
  }
  async start() {
    this.finalText = ""; this.interim = ""; this.error = null; this.holding = true;
    this.rec.start();
  }
  stop() {
    this.holding = false;
    return new Promise((resolve) => {
      this._resolve = resolve;
      try { this.rec.stop(); } catch { resolve((this.finalText + this.interim).trim()); }
      setTimeout(() => resolve((this.finalText + this.interim).trim()), 2500);
    }).then((t) => { if (this.error) throw new Error(this.error); return t; });
  }
  abort() { this.holding = false; try { this.rec.abort(); } catch { /* ignore */ } }
  release() {}
}

/** Grabación de audio (para Whisper) */
export class AudioRecorder {
  constructor() { this.stream = null; }
  async start() {
    if (!this.stream?.active) {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
    }
    const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg"]
      .find((t) => window.MediaRecorder?.isTypeSupported?.(t)) ?? "";
    this.chunks = [];
    this.mr = new MediaRecorder(this.stream, type ? { mimeType: type } : undefined);
    this.mr.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    this.mr.start();
  }
  stop() {
    return new Promise((resolve) => {
      if (!this.mr || this.mr.state === "inactive") return resolve(null);
      this.mr.onstop = () => resolve(new Blob(this.chunks, { type: this.mr.mimeType || "audio/webm" }));
      this.mr.stop();
    });
  }
  abort() { try { this.mr?.stop(); } catch { /* ignore */ } }
  release() { this.stream?.getTracks().forEach((t) => t.stop()); this.stream = null; }
}

/** Whisper como "listener": graba y transcribe en el backend */
class WhisperListener {
  constructor(lang = "en") { this.rec = new AudioRecorder(); this.lang = lang; }
  start() { return this.rec.start(); }
  async stop() {
    const blob = await this.rec.stop();
    if (!blob || blob.size < 1500) return "";
    return (await api.transcribe(blob, this.lang)).text ?? "";
  }
  async stopRaw() { return this.rec.stop(); } // para la conversación: se envía el audio directamente
  abort() { this.rec.abort(); }
  release() { this.rec.release(); }
}

// Un listener por motor e idioma, reutilizado en toda la app (evita pedir permisos una y otra vez)
// lang: "en" (normal) o "es" (cuando le preguntas a Sam en castellano)
const listeners = {};
export function getListener(engine, onInterim, lang = "en") {
  const k = `${engine}:${lang}`;
  if (!listeners[k]) {
    listeners[k] = engine === "native" ? new NativeListener(null, lang)
      : engine === "webspeech" ? new WebSpeechListener(null, lang) : new WhisperListener(lang);
  }
  listeners[k].onInterim = onInterim;
  return listeners[k];
}
export function releaseMic() { Object.values(listeners).forEach((l) => l.release()); }

/**
 * Convierte un botón en "mantener pulsado para hablar".
 * onText(texto) recibe lo reconocido. Devuelve { release } para soltar el micro.
 */
export function holdToTalk(btn, { getEngine, onText, onInterim, onState, minMs = 350 }) {
  let listener = null, recording = false, t0 = 0, busy = false;

  const begin = async (e) => {
    e?.preventDefault?.();
    if (busy || recording) return;
    stopSpeaking();
    listener = getListener(getEngine(), onInterim);
    recording = true; t0 = Date.now();
    btn.classList.add("recording");
    onState?.("recording");
    try { await listener.start(); }
    catch (err) {
      recording = false; btn.classList.remove("recording"); onState?.("idle");
      onState?.("error", err.name === "NotAllowedError" ? "Permite el micrófono para poder hablar" : err.message);
    }
  };
  const end = async () => {
    if (!recording) return;
    recording = false;
    btn.classList.remove("recording");
    if (Date.now() - t0 < minMs) { listener.abort(); onState?.("short"); return; }
    busy = true; btn.classList.add("busy"); onState?.("busy");
    try { await onText(await listener.stop()); }
    catch (err) { onState?.("error", err.message); }
    finally { busy = false; btn.classList.remove("busy"); onState?.("idle"); }
  };

  btn.addEventListener("pointerdown", (e) => { btn.setPointerCapture?.(e.pointerId); begin(e); });
  btn.addEventListener("pointerup", end);
  btn.addEventListener("pointercancel", end);
  btn.addEventListener("contextmenu", (e) => e.preventDefault());
}

// =====================================================================
// TTS
// =====================================================================
let webVoices = [];
let nativeVoices = null; // [{name, lang, index}]

function loadWebVoices() {
  if (!("speechSynthesis" in window)) return [];
  webVoices = speechSynthesis.getVoices().filter((v) => v.lang?.toLowerCase().startsWith("en"));
  return webVoices;
}
if (!isNative && "speechSynthesis" in window) {
  loadWebVoices();
  speechSynthesis.onvoiceschanged = loadWebVoices;
}

/** Lista de voces en inglés: [{ name, lang }] */
export async function englishVoices() {
  if (isNative && plugin("TextToSpeech")) {
    if (!nativeVoices) {
      try {
        const { voices } = await plugin("TextToSpeech").getSupportedVoices();
        // iOS indica la calidad en el identificador (…voice.premium.en-US.Ava): la añadimos al nombre
        const tag = (v) => /premium/i.test(v.voiceURI ?? "") ? " (Premium)" : /enhanced/i.test(v.voiceURI ?? "") ? " (Mejorada)" : "";
        nativeVoices = voices.map((v, index) => ({ name: `${v.name}${tag(v)}`, lang: v.lang, index }))
          .filter((v) => v.lang?.toLowerCase().startsWith("en"));
      } catch { nativeVoices = []; }
    }
    return nativeVoices;
  }
  return (webVoices.length ? webVoices : loadWebVoices()).map((v) => ({ name: v.name, lang: v.lang }));
}

const PREFERRED = [/premium/i, /enhanced/i, /mejorada/i, /natural/i, /online/i, /^ava/i, /^evan/i, /samantha/i, /google us english/i, /jenny/i, /aria/i];

async function chooseVoice(name, alt = false) {
  const voices = await englishVoices();
  if (!voices.length) return null;
  const main = (() => {
    if (name) { const v = voices.find((x) => x.name === name); if (v) return v; }
    const us = voices.filter((v) => /en[-_]US/i.test(v.lang));
    for (const re of PREFERRED) {
      const v = us.find((x) => re.test(x.name)) ?? voices.find((x) => re.test(x.name));
      if (v) return v;
    }
    return us[0] ?? voices[0];
  })();
  if (!alt) return main;
  // Segunda voz para diálogos: otra voz distinta, mejor de otro acento
  const others = voices.filter((v) => v.name !== main.name);
  const good = (list) => { for (const re of PREFERRED) { const v = list.find((x) => re.test(x.name)); if (v) return v; } return list[0]; };
  return good(others.filter((v) => /en[-_]GB/i.test(v.lang))) ?? good(others) ?? main;
}

// ---------------------------------------------------------------------
// Voz natural (Azure). Preferencias por dispositivo (localStorage).
// ---------------------------------------------------------------------
export const AZURE_VOICES = [
  { id: "en-US-AvaMultilingualNeural", label: "Ava · mujer, EE. UU. (recomendada)" },
  { id: "en-US-AndrewMultilingualNeural", label: "Andrew · hombre, EE. UU." },
  { id: "en-US-EmmaMultilingualNeural", label: "Emma · mujer, EE. UU." },
  { id: "en-US-BrianMultilingualNeural", label: "Brian · hombre, EE. UU." },
  { id: "en-GB-AdaMultilingualNeural", label: "Ada · mujer, Reino Unido" },
  { id: "en-GB-OllieMultilingualNeural", label: "Ollie · hombre, Reino Unido" },
];
const ALT_VOICE = {
  "en-US-AvaMultilingualNeural": "en-US-AndrewMultilingualNeural",
  "en-US-AndrewMultilingualNeural": "en-US-AvaMultilingualNeural",
  "en-US-EmmaMultilingualNeural": "en-US-BrianMultilingualNeural",
  "en-US-BrianMultilingualNeural": "en-US-EmmaMultilingualNeural",
  "en-GB-AdaMultilingualNeural": "en-GB-OllieMultilingualNeural",
  "en-GB-OllieMultilingualNeural": "en-GB-AdaMultilingualNeural",
};

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };

/** "azure" (voz natural) o "system" (voces del dispositivo) */
export const ttsEngine = () => lsGet("ttsEngine") || "system"; // Azure es opcional (necesita cuenta)
export const azureVoice = () => lsGet("azureVoice") || AZURE_VOICES[0].id;
export function setTtsPrefs({ engine, voice }) {
  if (engine) lsSet("ttsEngine", engine);
  if (voice) lsSet("azureVoice", voice);
  azureDownUntil = 0;
}

let azureDownUntil = 0;   // si Azure falla, usamos la voz del sistema un rato
const memCache = new Map(); // clave → Blob (últimos audios, para 🔊 repetir sin coste)
const CACHE_NAME = "speakup-tts-v1";
let player = null;
let playing = null; // { resolve } del audio en curso
let speakSeq = 0;   // cada speak() nuevo cancela el anterior

function getPlayer() {
  if (!player) {
    player = new Audio();
    player.preload = "auto";
    player.setAttribute("playsinline", "");
  }
  return player;
}

async function sha(s) {
  try {
    const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch { return encodeURIComponent(s).slice(0, 400); }
}

async function azureBlob(segments, voice, rate) {
  const key = await sha(JSON.stringify([voice, rate, segments]));
  if (memCache.has(key)) return memCache.get(key);
  const url = `https://tts.speakup.local/${key}.mp3`;
  let cache = null;
  try { cache = await caches.open(CACHE_NAME); const hit = await cache.match(url); if (hit) { const b = await hit.blob(); remember(key, b); return b; } }
  catch { cache = null; }
  const blob = await api.ttsAudio(segments, voice, rate);
  remember(key, blob);
  try { await cache?.put(url, new Response(blob, { headers: { "Content-Type": "audio/mpeg" } })); } catch { /* ignore */ }
  return blob;
}
function remember(key, blob) {
  memCache.set(key, blob);
  if (memCache.size > 80) memCache.delete(memCache.keys().next().value);
}

function playBlob(blob, seq) {
  return new Promise((resolve) => {
    if (seq !== speakSeq) return resolve();
    const a = getPlayer();
    const url = URL.createObjectURL(blob);
    const done = () => { URL.revokeObjectURL(url); a.onended = a.onerror = null; if (playing?.resolve === done) playing = null; resolve(); };
    playing = { resolve: done };
    a.onended = a.onerror = done;
    a.src = url;
    a.playbackRate = 1;
    a.play().catch(done);
  });
}

/** Intenta la voz natural. Devuelve true si ha sonado (o se ha cancelado), false para usar la del sistema. */
async function speakAzure(segments, { rate, alt, azureVoiceId }, seq) {
  if (Date.now() < azureDownUntil) return false;
  const main = azureVoiceId || azureVoice();
  const voice = alt ? (ALT_VOICE[main] ?? main) : main;
  // La voz natural ya es pausada: suavizamos la escala de velocidad del sistema (0.8 → -12 %)
  const r = Math.round((1 + (rate - 1) * 0.6) * 100) / 100;
  try {
    const blob = await azureBlob(segments, voice, r);
    await playBlob(blob, seq);
    return true;
  } catch (e) {
    if (seq !== speakSeq) return true;
        // 400 = servidor sin actualizar · 501 = Azure sin configurar → paso a la voz del sistema y lo recuerdo
    const off = e.status === 501 || e.status === 400;
    if (off) lsSet("ttsEngine", "system");
    azureDownUntil = Date.now() + (off ? 864e5 : 120000);
    toast(off ? "Voz natural (Azure) no configurada: uso la mejor voz del dispositivo"
      : e.status === 429 ? "Voz natural: cupo agotado, uso la voz del sistema"
      : "Voz natural no disponible ahora: uso la voz del sistema");
    return false;
  }
}

/** Voz del sistema para un trozo de texto. lang: "en" | "es" */
async function speakSystem(text, { rate = 0.8, voiceName = null, alt = false, lang = "en" } = {}) {
  const v = lang === "es" ? null : await chooseVoice(voiceName, alt);
  const L = lang === "es" ? "es-ES" : (v?.lang ?? "en-US");
  if (isNative && plugin("TextToSpeech")) {
    try {
      await plugin("TextToSpeech").stop();
      await plugin("TextToSpeech").speak({
        text, lang: L, rate, pitch: 1.0, volume: 1.0,
        ...(v?.index != null ? { voice: v.index } : {}), category: "playback",
      });
    } catch { /* interrumpido */ }
    return;
  }
  return new Promise((resolve) => {
    if (!("speechSynthesis" in window)) return resolve();
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (lang === "es") {
      const es = speechSynthesis.getVoices().filter((x) => x.lang?.toLowerCase().startsWith("es"));
      const best = es.find((x) => /natural|online|premium|enhanced|mónica|monica|google español/i.test(x.name) && /es[-_]ES/i.test(x.lang))
        ?? es.find((x) => /es[-_]ES/i.test(x.lang)) ?? es[0];
      if (best) u.voice = best;
    } else {
      const wv = webVoices.find((x) => x.name === v?.name);
      if (wv) u.voice = wv;
    }
    u.lang = L;
    u.rate = rate;
    u.onend = u.onerror = () => resolve();
    speechSynthesis.speak(u);
  });
}

/**
 * Lee texto mezclando idiomas: segments = [{ lang: "en"|"es", text }].
 * Con la voz natural, la misma voz habla los dos idiomas.
 */
export async function speakSegments(segments, opts = {}) {
  segments = (segments ?? []).filter((x) => x?.text?.trim());
  if (!segments.length) return;
  stopSpeaking();
  const seq = ++speakSeq;
  const o = { rate: 0.8, ...opts };
  const engine = o.engine ?? ttsEngine();
  if (engine === "azure" && await speakAzure(segments, o, seq)) return;
  for (const sg of segments) {
    if (seq !== speakSeq) return;
    await speakSystem(sg.text, { ...o, lang: sg.lang });
  }
}

/** Lee un texto en inglés. Se resuelve al terminar. */
export function speak(text, opts = {}) {
  if (!text) return Promise.resolve();
  return speakSegments([{ lang: "en", text }], opts);
}

/** "Se dice [[backup]]." → [{es:"Se dice"}, {en:"backup"}, {es:"."}] */
export function splitMixed(text) {
  const out = [];
  String(text ?? "").split(/\[\[(.+?)\]\]/g).forEach((part, i) => {
    const t = part.trim();
    if (t && /[\p{L}\p{N}]/u.test(t)) out.push({ lang: i % 2 ? "en" : "es", text: t });
  });
  return out;
}

export function stopSpeaking() {
  speakSeq++;
  if (player) { try { player.pause(); } catch { /* ignore */ } }
  playing?.resolve();
  if (isNative && plugin("TextToSpeech")) { plugin("TextToSpeech").stop().catch(() => {}); return; }
  if ("speechSynthesis" in window) speechSynthesis.cancel();
}

/** iOS/Safari solo permite sonido tras un toque: llamar dentro de un click. */
export function unlockAudio() {
  // Desbloquea el reproductor de la voz natural con un audio vacío
  try {
    const a = getPlayer();
    if (!a.src) {
      a.src = "data:audio/mpeg;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYwLjE2LjEwMAAAAAAAAAAAAAAA//OEwAAAAAAAAAAAAEluZm8AAAAPAAAABwAAA2AAVVVVVVVVVVVVVVVVVVVxcXFxcXFxcXFxcXFxcY6Ojo6Ojo6Ojo6Ojo6Oqqqqqqqqqqqqqqqqqqqqx8fHx8fHx8fHx8fHx8fj4+Pj4+Pj4+Pj4+Pj4///////////////////AAAAAExhdmM2MC4zMQAAAAAAAAAAAAAAACQEIAAAAAAAAANgmVBi7QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//NExAAAAANIAAAAAExBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMu//NExFMAAANIAAAAADEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMu//NExKYAAANIAAAAADEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMu//NExKwAAANIAAAAADEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMu//NExKwAAANIAAAAADEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NExKwAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NExKwAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV";
      a.play().then(() => a.pause()).catch(() => {});
    }
  } catch { /* ignore */ }
  if (isNative || !("speechSynthesis" in window)) return;
  const u = new SpeechSynthesisUtterance(" ");
  u.volume = 0;
  speechSynthesis.speak(u);
}
