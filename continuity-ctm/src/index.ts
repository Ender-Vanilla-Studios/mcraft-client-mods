import { CTM_GROUPS, getCTMGroup } from './ctmConfig';
import { CTMMesher } from './ctmMesher';

export interface CTMOptions {
  enabled: boolean;
}

export class ContinuityMod {
  private options: CTMOptions = { enabled: true };

  constructor(options?: Partial<CTMOptions>) {
    if (options) {
      this.options = { ...this.options, ...options };
    }
  }

  setEnabled(enabled: boolean) {
    this.options.enabled = enabled;
    try {
      localStorage.setItem('mcweb:continuityEnabled', JSON.stringify(enabled));
    } catch {}
  }

  isEnabled(): boolean {
    try {
      const stored = localStorage.getItem('mcweb:continuityEnabled');
      if (stored !== null) return JSON.parse(stored);
    } catch {}
    return this.options.enabled;
  }

  computeMask(blocks: Uint8Array | number[], x: number, y: number, z: number, face: number, stateId: number, getBlockName: (id: number) => string): number {
    if (!this.isEnabled()) return 0;
    return CTMMesher.computeBitmask(blocks, x, y, z, face, stateId, getBlockName);
  }
}

export const continuityMod = new ContinuityMod();
export { CTM_GROUPS, getCTMGroup, CTMMesher };
