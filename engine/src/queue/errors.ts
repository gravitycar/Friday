export class EngineControlNotAllowedError extends Error {
  override get name(): string {
    return this.constructor.name;
  }
}
