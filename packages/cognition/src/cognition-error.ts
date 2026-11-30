export class CognitionServiceError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "CognitionServiceError";
  }
}
