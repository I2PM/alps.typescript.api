/** How serious a Finding is, most serious first. The values are the names used in reports. */
export enum Severity {
  /** The implementing model breaks a rule of the specification. */
  ERROR = "error",
  /** The specification contradicts itself. */
  SPECIFICATION_ERROR = "specification error",
  /** A model uses something the verifier does not support yet, or a rule depends on something unknown. */
  NOT_CHECKED = "not checked",
  /** Something unknown, or something probably unintended. */
  WARNING = "warning",
  /** Allowed, but good to know. */
  NOTE = "note",
}
