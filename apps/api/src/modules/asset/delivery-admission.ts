import { ServiceUnavailableException } from "@nestjs/common";

const MAX_ACTIVE = 4;
const MAX_WAITING = 8;
const MAX_WAIT_MS = 1500;

type DeliveryResponse = Readonly<{
  destroyed: boolean;
  once: (event: "finish" | "close", listener: () => void) => void;
  off: (event: "finish" | "close", listener: () => void) => void;
}>;
type Release = () => void;
type Admit = () => void;
let active = 0;
const waiting = new Set<Admit>();

/** Share the same media delivery limit without dropping short bursts of parallel requests. */
export async function claimMediaDelivery(response: DeliveryResponse): Promise<Release> {
  if (response.destroyed || waiting.size >= MAX_WAITING) throw busy();
  if (active < MAX_ACTIVE) return takeSlot(response);

  return new Promise<Release>((resolve, reject) => {
    const clear = (): void => {
      waiting.delete(admit);
      clearTimeout(timer);
      response.off("close", cancel);
    };
    const cancel = (): void => {
      clear();
      reject(busy());
    };
    const admit = (): void => {
      if (response.destroyed) {
        cancel();
        return;
      }
      clear();
      resolve(takeSlot(response));
    };
    const timer = setTimeout(cancel, MAX_WAIT_MS);
    waiting.add(admit);
    response.once("close", cancel);
  });
}

function takeSlot(response: DeliveryResponse): Release {
  active++;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    active--;
    response.off("finish", release);
    response.off("close", release);
    while (active < MAX_ACTIVE && waiting.size > 0) waiting.values().next().value?.();
  };
  response.once("finish", release);
  response.once("close", release);
  return release;
}

const busy = (): ServiceUnavailableException =>
  new ServiceUnavailableException("Media delivery is busy. Retry shortly.");
