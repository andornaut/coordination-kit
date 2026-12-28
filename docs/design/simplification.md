# Simplification policy

See the [coordination design](coordination.md) and [store reference](../reference/store.md)
for the current model.

## Trust and metadata

Coordination Kit runs inside a trusted workspace.
Access to send a message or write workspace state is sufficient authorization for
that operation. Routine commands need no separate role grants, agent identity
proof or confirmation. A role identifies who acted, where a message goes or who
owns a work item. The acting role comes from the session, and a plain
shell is the operator. Each thing has one way of doing it: no compatibility
aliases, second paths or deprecation period. A renamed or removed command, flag
or configuration key stops working in the release that changes it.

Every Boolean that can be omitted defaults to `false`, so omitting it means false: optional parameters, option keys,
optional fields, configuration, CLI options and environment variables. A caller that wants `true` passes it explicitly;
a Boolean may instead take a positive name for the other state, such as `flat` for `lit: true` or `manual` for
`auto: true`, or become an enum. Names never start with `no`, `disable`, `skip` or `without`. Required Booleans,
computed state and external schemas are exempt, and so is
[`autoUpdate`](../reference/configuration.md#user-configuration), which is on by default. Stored records and store
events keep their names unless a migration ships with the change.

Validate metadata at the command boundary and before committing state. Required
fields must be present, valid and unambiguous. Missing required metadata is a
correctness error. Return a specific error before any side effect. Optional
fields can be omitted. Preserve explicit decisions and the state checks
that make an operation correct. Native conversation identifiers route native
effects. Repository, CI and deployment credentials remain at their external
service boundaries.

## Upgrades

Planned downtime is acceptable. Prefer stopping affected writers and runners,
migrating or upgrading offline, and restarting with verified state. Document
the stop, migration, verification and restart steps. Keep any existing records
needed to verify that work, messages, and decisions survived. Add continuous
operation or live migration machinery only for a concrete availability
requirement.
