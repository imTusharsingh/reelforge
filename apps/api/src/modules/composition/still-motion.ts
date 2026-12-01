export type StillMotion = "push-in" | "pull-out";
export type StillSource = { decoder: "png" | "mjpeg"; motion: StillMotion };

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpeg = Buffer.from([255, 216, 255]);

export function stillSource(bytes: Buffer, motion: StillMotion): StillSource {
  if (bytes.length > 25 * 1024 * 1024) throw new Error("Still image exceeds 25 MiB");
  if (bytes.subarray(0, png.length).equals(png)) return { decoder: "png", motion };
  if (bytes.subarray(0, jpeg.length).equals(jpeg)) return { decoder: "mjpeg", motion };
  throw new Error("Expected a pinned PNG or JPEG still image");
}

export function stillMotionFilter(still: StillSource, seconds: number): string {
  const frames = Math.max(1, Math.ceil(seconds * 24));
  const progress = `min(1,on/${Math.max(1, frames - 1)})`;
  const zoom = still.motion === "push-in" ? `1+0.12*${progress}` : `1.12-0.12*${progress}`;
  return [
    "crop=w='max(1,min(iw,ih*9/16))':h='max(1,min(ih,iw*16/9))'",
    "scale=1440:2560:flags=lanczos",
    "setsar=1",
    `zoompan=z='${zoom}':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=${frames}:s=1080x1920:fps=24`,
  ].join(",");
}
