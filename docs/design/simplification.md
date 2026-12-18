# Simplification policy

See the [coordination design](coordination.md) and [store reference](../reference/store.md)
for the current model.

## Trust and metadata

Coordination Kit, Delivery Kit and Workspace Kit run inside a trusted workspace.
Access to send a message or write workspace state is sufficient authorization for
that operation. Routine commands need no separate role grants, agent identity
proof or confirmation. A role identifies who acted, where a message goes or who
owns a work item. The acting role comes from the session binding, and a plain
shell is the operator. Each thing has one way of doing it: no compatibility
aliases or second paths. A flag or configuration key deprecated in a minor
release stays accepted, listed by `check` where it is configuration, until the
next major release removes it.

Every Boolean that can be omitted defaults to `false`, so omitting it means
false: optional parameters, option keys, optional fields, configuration, CLI
options and environment variables. A caller that wants `true` passes it
explicitly; a Boolean may instead take a positive name for the other state, such
as `flat` for `lit: true` or `manual` for `auto: true`, or become an enum. Names
never start with `no`, `disable`, `skip` or `without`. Required Booleans, computed state and
external schemas are exempt. Stored records and store events keep their names
unless a migration ships with the change.

Validate metadata at the command boundary and before committing state. Required
fields must be present, valid and unambiguous. Missing required metadata is a
correctness error. Return a specific error before any side effect. Optional
fields can be omitted. Preserve explicit decisions, holds, and the state checks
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

## Work items

| ID      | Title                                                                      | Link                                                                                       |
| ------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0016 | Phase 1: stable entry points and growth stop                               | [ck-0016.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0016.md) |
| ck-0017 | Phase 2: one store and one message path                                    | [ck-0017.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0017.md) |
| ck-0018 | Phase 3: work, decisions, questions and holds                              | [ck-0018.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0018.md) |
| ck-0019 | Phase 4: thin protocol and retirement                                      | [ck-0019.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0019.md) |
| ck-0020 | Add a cross-repository status command and proposed and declined work items | [ck-0020.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0020.md) |
| ck-0022 | Persist explicit answers before Markdown projection                        | [ck-0022.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0022.md) |
| ck-0023 | Report open work, questions and holds together                             | [ck-0023.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0023.md) |
| ck-0027 | Migrate coordination to role-owned filesystem records                      | [ck-0027.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0027.md) |
| ck-0162 | Simplify trusted workspace commands and offline upgrades                   | [ck-0162.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0162.md) |
| ck-0163 | Remove unused coordination bookkeeping                                     | [ck-0163.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0163.md) |
| ck-0222 | Remove dead code, GitLab and the docs planner                              | [ck-0222.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0222.md) |
