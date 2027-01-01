/**
 * The number of the operations of the socket (socket.ts), which each reply of the plugin has as `protocol`. One
 * plugin serves workspaces with kits of several releases, and a kit refuses a plugin with another number. So raise it
 * only when a kit and a plugin of the two sides of a change would misunderstand each other: a new operation that a
 * kit needs, or another meaning of a field. A new optional field whose absence keeps the old meaning needs no new
 * number. It is apart from the protocols of the wake service.
 *
 * The plugin and the CLI both import this file, so it imports nothing.
 */
export const PLUGIN_PROTOCOL = 1;
