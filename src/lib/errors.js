// Consistent application error shape: { error: { code, message, details } } (spec §12).
export class AppError extends Error {
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.expose = true;
  }
}

export const badRequest = (code, message, details) => new AppError(400, code, message, details);
export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code, message, details) => new AppError(409, code, message, details);
export const tooLarge = (code, message, details) => new AppError(413, code, message, details);
export const unprocessable = (code, message, details) => new AppError(422, code, message, details);
