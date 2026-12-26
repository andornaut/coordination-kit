// The wall clock as an explicit dependency. Library code takes a `Clock`; system-port defaults
// supply the real one.

/** The current instant. */
export type Clock = () => Date;
