// Dictation into a text field (the chat composer, a line comment): the
// words land in the draft as they are heard, and nothing is sent without
// the person sending it. Uses the system's speech recognition through the
// web view when it offers it; otherwise says how to use the system's own
// dictation, which works in every field.

const Recognition = () => globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;

export const voiceAvailable = () => typeof Recognition() === "function";

/// The recognition language for the window's language.
export function speechLanguage(code) {
  return { ru: "ru-RU", en: "en-US" }[String(code).slice(0, 2)] ?? "en-US";
}

/// The draft with what was heard: kept apart from it by one space.
export function joinHeard(draft, heard) {
  const words = heard.trim();
  if (!words) return draft;
  if (!draft) return words;
  return /\s$/.test(draft) ? `${draft}${words}` : `${draft} ${words}`;
}

let active = null;

export const listening = (field) => !!active && active.field === field;

/// Starts listening into `field`, or stops when it already is. `onChange`
/// follows every change of state and text; `onError` gets a message.
export function toggleDictation(field, { lang = "en", onChange = () => {}, onError = () => {} } = {}) {
  if (active) {
    const same = active.field === field;
    active.recognition.stop();
    if (same) return;
  }
  const Speech = Recognition();
  if (typeof Speech !== "function") {
    onError("unavailable");
    return;
  }
  const recognition = new Speech();
  recognition.lang = speechLanguage(lang);
  recognition.continuous = true;
  recognition.interimResults = true;
  const start = field.value;
  const session = { field, recognition };
  active = session;
  recognition.onresult = (event) => {
    let heard = "";
    for (let i = 0; i < event.results.length; i++) heard += event.results[i][0].transcript;
    field.value = joinHeard(start, heard);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    onChange();
  };
  recognition.onerror = (event) => onError(event.error === "not-allowed" ? "denied" : event.error || "failed");
  recognition.onend = () => {
    if (active === session) active = null;
    onChange();
  };
  recognition.start();
  onChange();
}
