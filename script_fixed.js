/* This is a second version used if you get 500 internal server error */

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
        const cache = attempt === 1 ? "default" : "reload";
        response = await fetch(url, { credentials: "omit", cache, signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await decode(response);
      } catch (error) {
        const clientError = response?.status >= 400 && response.status < 500;
        if (stop.signal.aborted || clientError || attempt === 3) {
          const failure = new Error(`Could not load ${url} (${error.message})`, { cause: error });
          if (response && !response.ok) failure.status = response.status;
          throw failure;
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

  const levels = images.Zooms
    .map((zoom, index) => ({ ...zoom, level: zoom?.level ?? index }))
    .filter(zoom => isSize(zoom.width) && isSize(zoom.height) &&
      Number.isInteger(zoom.level) && zoom.level >= 0)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  if (!levels.length) throw new Error("Yandex did not return any usable panorama resolutions.");

  const best = levels[0];
  const { width, height } = best;
  const columns = Math.ceil(width / tileWidth);
  const total = columns * Math.ceil(height / tileHeight);
  const tileBase = `https://pano.maps.yandex.net/${encodeURIComponent(images.imageId)}`;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
  if (!ctx) throw new Error(`Chromium could not create a ${width} ? ${height} canvas.`);

  let nextTile = 0;
  let completed = 0;
  let replaced = 0;
  const fallbackTiles = new Map();
  const fallbackLevels = new Set();

  async function loadTile(zoom, x, y) {
    const url = `${tileBase}/${zoom.level}.${x}.${y}`;
    let bitmap;
    try {
      bitmap = await read(url, async response => createImageBitmap(await response.blob()));
    } catch (error) {
      if (error.status >= 500 || error.status === 404 || error.status === 410) return { error };
      throw error;
    }

    const w = Math.min(tileWidth, zoom.width - x * tileWidth);
    const h = Math.min(tileHeight, zoom.height - y * tileHeight);
    if (bitmap.width < w || bitmap.height < h) {
      bitmap.close();
      return { error: new Error(`Tile ${url} is smaller than expected.`) };
    }
    return { bitmap, w, h };
  }

  function loadFallbackTile(zoom, x, y) {
    const key = `${zoom.level}.${x}.${y}`;
    if (!fallbackTiles.has(key)) fallbackTiles.set(key, loadTile(zoom, x, y));
    return fallbackTiles.get(key);
  }

  async function fillRegion(region, levelIndex, cause) {
    const zoom = levels[levelIndex];
    if (!zoom) throw new Error(`Yandex could not supply an area at any resolution. ${cause.message}`, { cause });

    // Map tile boundaries to the output grid using the size of the entire panorama at each level.
    const spanX = tileWidth * width / zoom.width;
    const spanY = tileHeight * height / zoom.height;
    const endX = Math.min(Math.ceil(region.right / spanX), Math.ceil(zoom.width / tileWidth));
    const endY = Math.min(Math.ceil(region.bottom / spanY), Math.ceil(zoom.height / tileHeight));

    for (let y = Math.floor(region.top / spanY); y < endY; y++) {
      const top = Math.round(y * spanY);
      const bottom = Math.min(height, Math.round((y + 1) * spanY));
      for (let x = Math.floor(region.left / spanX); x < endX; x++) {
        const left = Math.round(x * spanX);
        const right = Math.min(width, Math.round((x + 1) * spanX));
        const overlap = {
          left: Math.max(region.left, left),
          top: Math.max(region.top, top),
          right: Math.min(region.right, right),
          bottom: Math.min(region.bottom, bottom),
        };
        const w = overlap.right - overlap.left;
        const h = overlap.bottom - overlap.top;
        if (w <= 0 || h <= 0) continue;

        const tile = await loadFallbackTile(zoom, x, y);
        if (tile.error) {
          await fillRegion(overlap, levelIndex + 1, tile.error);
          continue;
        }

        ctx.save();
        try {
          ctx.beginPath();
          ctx.rect(overlap.left, overlap.top, w, h);
          ctx.clip();
          ctx.drawImage(tile.bitmap, 0, 0, tile.w, tile.h, left, top, right - left, bottom - top);
        } finally {
          ctx.restore();
        }
        fallbackLevels.add(zoom);
      }
    }
  }

  async function downloadTiles() {
    while (!stop.signal.aborted && nextTile < total) {
      const index = nextTile++;
      const x = index % columns;
      const y = Math.floor(index / columns);
      const left = x * tileWidth;
      const top = y * tileHeight;
      const tile = await loadTile(best, x, y);
      if (tile.error) {
        replaced++;
        if (replaced === 1) {
          console.warn(`Yandex panorama · ${tile.error.message}. Trying lower-resolution tiles for this area.`);
        }
        const right = Math.min(width, left + tileWidth);
        const bottom = Math.min(height, top + tileHeight);
        await fillRegion({ left, top, right, bottom }, 1, tile.error);
      } else {
        try {
          ctx.drawImage(tile.bitmap, 0, 0, tile.w, tile.h, left, top, tile.w, tile.h);
        } finally {
          tile.bitmap.close();
        }
      }
      completed++;
      if (completed % 100 === 0 || completed === total) {
        console.info(`Yandex panorama · ${completed}/${total} tiles`);
      }
    }
  }

  console.info(`Yandex panorama · ${width} ? ${height} · ${total} tiles`);
  const workers = Array.from({ length: Math.min(6, total) }, downloadTiles);
  try {
    await Promise.all(workers);
  } catch (error) {
    stop.abort();
    await Promise.allSettled(workers);
    canvas.width = 0;
    throw error;
  } finally {
    for (const result of await Promise.allSettled(fallbackTiles.values())) {
      if (result.status === "fulfilled") result.value.bitmap?.close();
    }
  }

  if (replaced) {
    const resolutions = levels.filter(zoom => fallbackLevels.has(zoom))
      .map(zoom => `${zoom.width} ? ${zoom.height}`);
    console.warn(`Yandex panorama · Replaced ${replaced}/${total} tiles using ${resolutions.join(", ")} imagery.`);
  }
  console.info("Yandex panorama · Encoding PNG…");
  const png = await canvas.convertToBlob({ type: "image/png" }).finally(() => { canvas.width = 0; });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(png);
  link.download = `yandex-panorama-${panorama.panoramaId ?? images.imageId}-${width}x${height}.png`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  console.info(`Yandex panorama · ${link.download}`);
})();
