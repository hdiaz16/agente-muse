// Voz en la interfaz web (ronda F): grabar con MediaRecorder y mandar a
// /api/voice/stt; reproducir texto con /api/voice/tts. Listo para montar:
//   <script src="/voice.js"></script>
//   const texto = await AgenteVoz.grabarYTranscribir(); // pide micrófono
//   await AgenteVoz.hablar("Hola, soy tu agente.");
// Requiere contexto seguro (https o localhost) para el micrófono.
(function () {
  let recorder = null;
  let chunks = [];

  async function estado() {
    const res = await fetch("/api/voice/status");
    return res.json(); // { configured, ttsModel, sttModel }
  }

  async function iniciarGrabacion() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    chunks = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = e => chunks.push(e.data);
    recorder.start();
    return recorder;
  }

  function detenerGrabacion() {
    return new Promise((resolve, reject) => {
      if (!recorder) return reject(new Error("No hay grabación en curso"));
      recorder.onstop = async () => {
        recorder.stream.getTracks().forEach(t => t.stop());
        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        recorder = null;
        try {
          resolve(await transcribir(blob));
        } catch (e) {
          reject(e);
        }
      };
      recorder.stop();
    });
  }

  async function transcribir(blob) {
    const form = new FormData();
    form.append("file", blob, "audio.webm");
    const res = await fetch("/api/voice/stt", { method: "POST", body: form });
    if (!res.ok) throw new Error("STT " + res.status + ": " + (await res.text()));
    return (await res.json()).text;
  }

  async function hablar(texto) {
    const res = await fetch("/api/voice/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: texto }),
    });
    if (!res.ok) throw new Error("TTS " + res.status + ": " + (await res.text()));
    const url = URL.createObjectURL(await res.blob());
    const audio = new Audio(url);
    audio.onended = () => URL.revokeObjectURL(url);
    await audio.play();
    return audio;
  }

  // Graba hasta que se llama detenerGrabacion() o pasan maxMs.
  async function grabarYTranscribir(maxMs) {
    await iniciarGrabacion();
    if (maxMs) setTimeout(() => recorder && detenerGrabacion(), maxMs);
    return detenerGrabacion;
  }

  window.AgenteVoz = { estado, iniciarGrabacion, detenerGrabacion, transcribir, hablar, grabarYTranscribir };
})();
