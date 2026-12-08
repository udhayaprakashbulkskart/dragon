/** An error with an HTTP status and a stable machine-readable code. */
export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

export function badRequest(code, message) {
  return new AppError(400, code, message);
}
