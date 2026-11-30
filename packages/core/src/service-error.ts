export class ServiceError extends Error {
  constructor(readonly statusCode: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ServiceError";
  }
}
