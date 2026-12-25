// Procedural CTM Atlas Generator for Mobile / iOS PWA optimization
// Zero heavy PNG dependencies - generates CTM variant tiles dynamically on Canvas 2D

export function generateCTMTiles(baseCanvas: HTMLCanvasElement | OffscreenCanvas, tileSize: number = 16): Map<string, HTMLCanvasElement | OffscreenCanvas> {
  const tiles = new Map<string, HTMLCanvasElement | OffscreenCanvas>();
  const ctx = baseCanvas.getContext('2d');
  if (!ctx) return tiles;

  const imgData = ctx.getImageData(0, 0, tileSize, tileSize);

  // Helper to create a variant tile
  const createVariant = (modifier: (x: number, y: number, r: number, g: number, b: number, a: number) => [number, number, number, number]) => {
    const canvas = document.createElement('canvas');
    canvas.width = tileSize;
    canvas.height = tileSize;
    const tCtx = canvas.getContext('2d')!;
    const newImgData = tCtx.createImageData(tileSize, tileSize);
    for (let i = 0; i < imgData.data.length; i += 4) {
      const x = (i / 4) % tileSize;
      const y = Math.floor((i / 4) / tileSize);
      const [r, g, b, a] = modifier(x, y, imgData.data[i], imgData.data[i+1], imgData.data[i+2], imgData.data[i+3]);
      newImgData.data[i] = r;
      newImgData.data[i+1] = g;
      newImgData.data[i+2] = b;
      newImgData.data[i+3] = a;
    }
    tCtx.putImageData(newImgData, 0, 0);
    return canvas;
  };

  // For CTM, we can generate simplified borderless / connected variants or sub-tile slices
  // For full-16 CTM, we generate 16 standard connectivity masks (or interior/edge variants)
  for (let mask = 0; mask < 16; mask++) {
    const tile = createVariant((x, y, r, g, b, a) => {
      // Example procedural border adjustment for connected glass/textures:
      // If mask indicates connection on edge (top/bottom/left/right), remove inner border shading or smooth edge.
      const isTopConnected = (mask & 1) !== 0;
      const isBottomConnected = (mask & 2) !== 0;
      const isLeftConnected = (mask & 4) !== 0;
      const isRightConnected = (mask & 8) !== 0;

      let factor = 1.0;
      if (!isTopConnected && y === 0) factor = 0.8;
      if (!isBottomConnected && y === tileSize - 1) factor = 0.8;
      if (!isLeftConnected && x === 0) factor = 0.8;
      if (!isRightConnected && x === tileSize - 1) factor = 0.8;

      return [r * factor, g * factor, b * factor, a];
    });
    tiles.set(`ctm_${mask}`, tile);
  }

  return tiles;
}
