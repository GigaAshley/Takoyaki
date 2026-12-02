// Small square previews for staged photos. Drawing a phone photo straight
// into a 60px tile keeps the whole decoded image in memory (~48 MB for
// 12 MP), which a page with dozens of attachments can't afford on a phone.
// Each photo is decoded once, one at a time, drawn into a small square and
// kept only as that square; the full decode is released straight away.

const THUMB_PX = 160;

let chain: Promise<unknown> = Promise.resolve();

// Resolves to an object URL for a THUMB_PX square JPEG, cropped to fill.
// Rejects when the browser can't decode the picture. Caller revokes the URL.
// A photo removed while waiting its turn is skipped (resolves to null).
export function makeThumbnail(file: Blob, stillWanted: () => boolean): Promise<string | null> {
  const job = chain.then(() => (stillWanted() ? draw(file) : null));
  chain = job.catch(() => undefined);
  return job;
}

async function draw(file: Blob): Promise<string> {
  const source = await decode(file);
  try {
    const w = source.width;
    const h = source.height;
    if (!w || !h) throw new Error("empty image");
    const side = Math.min(w, h);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = THUMB_PX;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.drawImage(source.image, (w - side) / 2, (h - side) / 2, side, side, 0, 0, THUMB_PX, THUMB_PX);
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.82));
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error("encode failed");
    return URL.createObjectURL(blob);
  } finally {
    source.release();
  }
}

interface Decoded {
  image: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

async function decode(file: Blob): Promise<Decoded> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { image: bmp, width: bmp.width, height: bmp.height, release: () => bmp.close() };
    } catch {
      // Fall through to an image element (older Safari lacks some options).
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    await img.decode();
    return {
      image: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      release: () => {
        img.src = "";
        URL.revokeObjectURL(url);
      },
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}
