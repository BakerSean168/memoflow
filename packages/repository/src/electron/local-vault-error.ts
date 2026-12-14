export class LocalVaultRuntimeError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'VALIDATION_ERROR' | 'CONFLICT' | 'FORBIDDEN' | 'INTERNAL_ERROR',
    message: string,
  ) {
    super(message);
    this.name = 'LocalVaultRuntimeError';
  }
}
