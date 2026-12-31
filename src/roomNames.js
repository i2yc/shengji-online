// Shared room name rules used by the browser client and the Worker.
export const ROOM_NAME_MIN = 2;
export const ROOM_NAME_MAX = 10;

const LETTER = /^\p{L}$/u;
const CHINESE_OR_LATIN = /^[\p{Script=Han}\p{Script=Latin}]$/u;

export function canonicalRoomCode(raw) {
  if (raw == null) return "";
  return String(raw).trim().normalize("NFC").toUpperCase().normalize("NFC");
}

function validChars(value) {
  const chars = Array.from(value);
  if (chars.length < ROOM_NAME_MIN || chars.length > ROOM_NAME_MAX) return false;
  let hasLetterOrDigit = false;
  for (const ch of chars) {
    if (/^[0-9]$/.test(ch) || (LETTER.test(ch) && CHINESE_OR_LATIN.test(ch))) {
      hasLetterOrDigit = true;
    } else if (ch !== "-" && ch !== "_") {
      return false;
    }
  }
  return hasLetterOrDigit;
}

export function parseRoomName(raw) {
  if (typeof raw !== "string") return { ok: false, error: "invalid_room_code" };
  const display = raw.trim().normalize("NFC");
  const code = canonicalRoomCode(display);
  if (!validChars(display) || !validChars(code)) return { ok: false, error: "invalid_room_code" };
  return { ok: true, code, display };
}

export function decodeRoomPath(segment) {
  if (typeof segment !== "string" || segment.length > 240) return { ok: false, error: "invalid_room_code" };
  try {
    return parseRoomName(decodeURIComponent(segment));
  } catch {
    return { ok: false, error: "invalid_room_code" };
  }
}
