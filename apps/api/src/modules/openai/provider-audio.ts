import { MediaValidationError } from "@reelforge/media";

export class InvalidProviderMedia extends MediaValidationError {
  constructor(
    message: string,
    readonly mimeType: string,
    readonly byteSize: number,
  ) {
    super(message);
  }
}

const formats = new Map([
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/flac", "flac"],
  ["audio/aac", "aac"],
  ["audio/ogg", "ogg"],
  ["audio/opus", "ogg"],
  ["audio/m4a", "mov"],
  ["audio/mp4", "mov"],
  ["audio/webm", "matroska"],
]);

const rawFormats = new Map([
  ["audio/l16", 1],
  ["audio/pcm", 1],
  ["audio/mulaw", 7],
  ["audio/alaw", 6],
]);

function audioContainer(body: Buffer, sniffFrame: boolean): string | undefined {
  const tag = body.toString("latin1", 0, 4);
  if (tag === "RIFF" && body.toString("latin1", 8, 12) === "WAVE") return "wav";
  if (tag === "OggS") return "ogg";
  if (tag === "fLaC") return "flac";
  if (sniffFrame && body.length >= 4 && body[0] === 0xff) {
    if ((body[1]! & 0xf6) === 0xf0) return "aac";
    if ((body[1]! & 0xe6) === 0xe2 && (body[2]! & 0xf0) !== 0xf0) return "mp3";
  }
  if (tag.startsWith("ID3")) return "mp3";
  if (body.toString("latin1", 4, 8) === "ftyp") return "mov";
  if (body.length >= 4 && body.readUInt32BE(0) === 0x1a45dfa3) return "matroska";
}

function wave(body: Buffer, format: number, parameters: string[], bigEndian: boolean): Buffer {
  const params = new Map(
    parameters.map((p) => {
      const [name, value] = p.trim().split("=");
      return [name?.trim(), value?.trim().replace(/^"(.*)"$/, "$1")] as const;
    }),
  );
  const rate = Number(
    params.get("rate") ?? params.get("sample_rate") ?? (format === 1 ? 24000 : 8000),
  );
  const channels = Number(params.get("channels") ?? 1);
  const bytes = format === 1 ? 2 : 1;
  if (
    !Number.isInteger(rate) ||
    rate < 8000 ||
    rate > 96000 ||
    ![1, 2].includes(channels) ||
    body.length % (bytes * channels)
  )
    throw new MediaValidationError("Invalid raw provider audio");
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + body.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(format, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * bytes * channels, 28);
  header.writeUInt16LE(bytes * channels, 32);
  header.writeUInt16LE(bytes * 8, 34);
  header.write("data", 36);
  header.writeUInt32LE(body.length, 40);
  return Buffer.concat([header, bigEndian ? body.swap16() : body]);
}

export function providerInput(
  input: Uint8Array,
  declared: string,
  pcmByteOrder?: "little" | "big",
): { body: Buffer; mimeType: string; format?: string } {
  if (!input.length || input.length > 100 * 1024 * 1024)
    throw new MediaValidationError("Invalid provider media");
  const body = Buffer.from(input);
  const [type = "", ...params] = declared
    .toLowerCase()
    .split(";")
    .map((part) => part.trim());
  if (["video/mp4", "image/png", "image/jpeg"].includes(type)) return { body, mimeType: type };
  if (!type.startsWith("audio/") && type !== "application/octet-stream")
    throw new MediaValidationError("Invalid provider media");
  const raw = rawFormats.get(type);
  const magic = audioContainer(body, !raw);
  if (!magic && raw) {
    const bigEndian =
      raw === 1 && (pcmByteOrder ?? (type === "audio/l16" ? "big" : "little")) === "big";
    return { body: wave(body, raw, params, bigEndian), mimeType: "audio/wav", format: "wav" };
  }
  const format = magic ?? formats.get(type);
  if (!format) throw new MediaValidationError("Invalid provider media");
  return {
    body,
    mimeType: format === "wav" ? "audio/wav" : format === "mp3" ? "audio/mpeg" : type,
    format,
  };
}
