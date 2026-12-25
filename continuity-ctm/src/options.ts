import { signal } from '@preact/signals-core';
import { continuityMod } from './index';

export interface RendererOptions {
  connectedTextures: boolean;
  requiresChunksReload: boolean;
}

export const RENDERER_DEFAULT_OPTIONS: RendererOptions = {
  connectedTextures: continuityMod.isEnabled(),
  requiresChunksReload: true
};

export const rendererOptions = signal<RendererOptions>(RENDERER_DEFAULT_OPTIONS);

export function setRendererOption<K extends keyof RendererOptions>(key: K, value: RendererOptions[K]) {
  rendererOptions.value = { ...rendererOptions.value, [key]: value };
  if (key === 'connectedTextures') {
    continuityMod.setEnabled(Boolean(value));
  }
}
