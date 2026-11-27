(async () => {
  const params = new URLSearchParams(location.search);
  const panoramaId = params.get("panorama[id]");
  const point = params.get("panorama[point]");
  if (!panoramaId && !point) {
    throw new Error("Open a Yandex Maps street panorama in this tab and run the script again.");
  }

  const api = new URL("https://api-maps.yandex.ru/services/panoramas/1.x/");
  api.search = new URLSearchParams({
    l: "stv",
    lang: "ru_RU",
    origin: "userAction",
    provider: "streetview",
    ...(panoramaId ? { oid: panoramaId } : { ll: point }),
  });

  const stop = new AbortController();

  async function read(url, decode) {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]);
        response = await fetch(url, { credentials: "omit", signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await decode(response);
      } catch (error) {
        const clientError = response?.status >= 400 && response.status < 500;
        if (stop.signal.aborted || clientError || attempt === 3) {
          throw new Error(`Could not load ${url} (${error.message})`, { cause: error });
        }
        await new Promise(resolve => setTimeout(resolve, attempt * 1000));
      }
    }
  }

  const { data } = await read(api, response => response.json());
  const panorama = data?.Data;
  const images = panorama?.Images;
  const { width: tileWidth, height: tileHeight } = images?.Tiles ?? {};
  const isSize = value => Number.isInteger(value) && value > 0;
  if (!images?.imageId || !Array.isArray(images.Zooms) || !isSize(tileWidth) || !isSize(tileHeight)) {
    throw new Error("Yandex did not return tile metadata for this panorama.");
  }
  if (panoramaId && panorama.panoramaId !== panoramaId) {
    throw new Error("Yandex returned a different panorama ID from the one in the address bar.");
  }

  const [best] = images.Zooms
    .map((zoom, index) => ({ ...zoom, level: zoom?.level ?? index }))
    .filter(zoom => isSize(zoom.width) && isSize(zoom.height) &&
      Number.isInteger(zoom.level) && zoom.level >= 0)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  if (!best) throw new Error("Yandex did not return any usable panorama resolutions.");

  const { width, height, level } = best;
  const columns = Math.ceil(width / tileWidth);
  const total = columns * Math.ceil(height / tileHeight);
  const tileBase = `https://pano.maps.yandex.net/${encodeURIComponent(images.imageId)}`;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
  if (!ctx) throw new Error(`Chromium could not create a ${width} × ${height} canvas.`);

  let nextTile = 0;
  let completed = 0;

  async function downloadTiles() {
    while (!stop.signal.aborted && nextTile < total) {
      const index = nextTile++;
      const x = index % columns;
      const y = Math.floor(index / columns);
      const url = `${tileBase}/${level}.${x}.${y}`;
      const bitmap = await read(url, async response => createImageBitmap(await response.blob()));
      try {
        const left = x * tileWidth;
        const top = y * tileHeight;
        const w = Math.min(tileWidth, width - left);
        const h = Math.min(tileHeight, height - top);
        if (bitmap.width < w || bitmap.height < h) {
          throw new Error(`Tile ${x},${y} is smaller than expected.`);
        }
        ctx.drawImage(bitmap, 0, 0, w, h, left, top, w, h);
      } finally {
        bitmap.close();
      }
      completed++;
      if (completed % 100 === 0 || completed === total) {
        console.info(`Yandex panorama · ${completed}/${total} tiles`);
      }
    }
  }

  console.info(`Yandex panorama · ${width} × ${height} · ${total} tiles`);
  const workers = Array.from({ length: Math.min(6, total) }, downloadTiles);
  let png;
  try {
    await Promise.all(workers);
    console.info("Yandex panorama · Encoding PNG…");
    png = await canvas.convertToBlob({ type: "image/png" });
  } catch (error) {
    stop.abort();
    await Promise.allSettled(workers);
    throw error;
  } finally {
    canvas.width = 0;
  }

  const link = document.createElement("a");
  link.href = URL.createObjectURL(png);
  link.download = `yandex-panorama-${panorama.panoramaId ?? images.imageId}-${width}x${height}.png`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  console.info(`Yandex panorama · ${link.download}`);
})();
