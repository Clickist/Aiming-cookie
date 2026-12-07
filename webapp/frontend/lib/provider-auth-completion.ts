import type { ProviderAuthOperation, ProviderProfile } from "./types";

export async function pollProviderAuthOperation(options: {
  getOperation: () => Promise<ProviderAuthOperation>;
  setOperation: (operation: ProviderAuthOperation) => void;
  profileId: number;
  takeResult: (profileId: number, operationId: string) => Promise<ProviderProfile>;
  onSaved: (profile: ProviderProfile) => void;
  clearCountdown: () => void;
  onSuccess: () => void;
  onFailure: (operation: ProviderAuthOperation | null) => void;
}): Promise<boolean> {
  let operation: ProviderAuthOperation;
  try {
    operation = await options.getOperation();
  } catch {
    options.onFailure(null);
    return false;
  }

  options.setOperation(operation);
  if (operation.status !== "succeeded") return true;

  options.clearCountdown();
  try {
    const saved = await options.takeResult(options.profileId, operation.id);
    options.onSaved(saved);
    options.onSuccess();
    return true;
  } catch {
    options.onFailure(operation);
    return false;
  }
}
