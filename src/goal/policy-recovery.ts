/** Состояние одного автоматического восстановления после отказа защитной проверки провайдера. */
export interface PolicyRecoveryAttempt {
  goalId: string;
  provider?: string;
  model?: string;
  /** Сжатие запущено самим восстановлением, а не владельцем. */
  requested?: boolean;
}

/** Разбирает настройку вида provider/model. */
export function splitModelSpec(spec: string): { provider: string; model: string } | undefined {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return undefined;
  return { provider: spec.slice(0, slash), model: spec.slice(slash + 1) };
}

export function createPolicyRecoveryState() {
  let attempt: PolicyRecoveryAttempt | undefined;
  return {
    begin(goalId: string, provider?: string, model?: string): boolean {
      if (attempt) return false;
      attempt = { goalId, ...(provider && model ? { provider, model } : {}) };
      return true;
    },
    current(): PolicyRecoveryAttempt | undefined {
      return attempt;
    },
    markRequested(): void {
      if (attempt) attempt.requested = true;
    },
    clear(goalId?: string): void {
      if (goalId === undefined || attempt?.goalId === goalId) attempt = undefined;
    },
  };
}

export type PolicyRecoveryState = ReturnType<typeof createPolicyRecoveryState>;
