import { randomUuid } from '../../../lib/randomUuid';
// One id per browser tab, made when the module loads. Another tab gets its own, so its accept can lose
// the race and get 409 call_already_answered instead of looking like the same device.
export const clientId: string = randomUuid();
