/** Status-only refusal: never stores kernel bodies or credential diagnostics. */
export class KernelNotifyError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "KernelNotifyError";
  }
}
