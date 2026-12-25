//@ts-check
// Continuity-CTM Mod for minecraft-web-client (threeJsBackend)
// Comprehensive inspection of world and renderer APIs.

export const worldReady = (world) => {
  console.log('[Continuity-CTM] worldReady hook triggered');
  if (!world) return;

  console.log('[Continuity-CTM] world keys:', Object.keys(world));
  if (world.renderer) console.log('[Continuity-CTM] renderer keys:', Object.keys(world.renderer));
  if (world.scene) console.log('[Continuity-CTM] scene children count:', world.scene.children?.length);
  
  // Try to inspect methods on world
  const proto = Object.getPrototypeOf(world);
  console.log('[Continuity-CTM] world prototype methods:', Object.getOwnPropertyNames(proto));

  if (typeof world.getBlock === 'function') {
    console.log('[Continuity-CTM] world.getBlock exists!');
  }
};

export const init = (context) => {
  if (context && context.world) {
    worldReady(context.world);
  } else if (globalThis.world) {
    worldReady(globalThis.world);
  }
};
