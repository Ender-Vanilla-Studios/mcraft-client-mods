//@ts-check
// Continuity-CTM Mod for minecraft-web-client (threeJsBackend)
// Deep inspection of sourceBlocksAtlases and blocksAtlasParser.

export const worldReady = (world) => {
  console.log('[Continuity-CTM] worldReady hook triggered');
  if (!world || !world.resourcesManager) return;

  const rm = world.resourcesManager;
  try {
    console.log('[Continuity-CTM] sourceBlocksAtlases keys:', rm.sourceBlocksAtlases ? Object.keys(rm.sourceBlocksAtlases) : 'none');
    if (rm.sourceBlocksAtlases) {
      for (const [k, v] of Object.entries(rm.sourceBlocksAtlases)) {
        console.log('[Continuity-CTM] atlas:', k, v);
      }
    }
    console.log('[Continuity-CTM] blocksAtlasParser:', rm.blocksAtlasParser);
    if (rm.blocksAtlasParser) {
      console.log('[Continuity-CTM] blocksAtlasParser keys:', Object.keys(rm.blocksAtlasParser));
      if (rm.blocksAtlasParser.canvas) {
        console.log('[Continuity-CTM] blocksAtlasParser canvas found!', rm.blocksAtlasParser.canvas);
      }
    }
  } catch (e) {
    console.error('[Continuity-CTM] Deep inspection error:', e);
  }
};

export const init = (context) => {
  if (context && context.world) {
    worldReady(context.world);
  } else if (globalThis.world) {
    worldReady(globalThis.world);
  }
};
