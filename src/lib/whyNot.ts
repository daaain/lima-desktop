// Why something can't be done to a VM now, for the button that would do it: it stays where Tab comes
// to it, `aria-disabled` and ignoring presses, with this as its tooltip and its description.
import { locked, type Instance, type VmAction } from './api';

/** Why `action` can't be done to the VM; undefined when it can. */
export function whyNot(inst: Instance, action: VmAction | 'resize'): string | undefined {
  // A lock first: stopping the VM wouldn't lift it. A restart is a stop and a start.
  const lock = (action === 'restart' ? ['stop', 'start'] : [action]).find((a) => locked(inst, a));
  if (lock) {
    if (lock === 'delete' && inst.protected) return 'Protected with `limactl protect`';
    return `Managed by ${inst.marker.manager ?? 'another tool'}${inst.marker.hint ? ` — ${inst.marker.hint}` : ''}`;
  }
  const running = inst.status === 'Running';
  if (action === 'delete') return running ? 'Stop it first' : undefined;
  if ((action !== 'start' && action !== 'resize') || inst.status === 'Stopped') return undefined;
  if (running && action === 'resize') return 'Stop the VM to resize it';
  return `Lima says its status is ${inst.status}: only a stopped VM can be ${action === 'start' ? 'started' : 'resized'}`;
}
