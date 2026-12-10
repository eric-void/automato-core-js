/**
 * Version of the core, MAJOR.MINOR.PATCH.
 * MAJOR.MINOR is shared with automato-core-py (src/automato/core/version.py): the two cores with the same MAJOR.MINOR do the same things
 * (same calls, same wire behavior). Change it in both when the shared API or the protocol changes (MAJOR for incompatible changes).
 * PATCH is per implementation: fixes and internal changes of this core only.
 *
 * It's a separate script, loaded by the client before the others: its version is part of the query string of the core scripts (cache busting).
 */
var AUTOMATO_CORE_VERSION = '1.0.2';

/**
 * The shared part of a version, "MAJOR.MINOR" (null if the version is not valid)
 */
function automato_core_api_level(version) {
  if (typeof version == 'undefined')
    version = AUTOMATO_CORE_VERSION;
  let parts = version ? String(version).split('.') : [];
  return parts.length >= 2 ? parts.slice(0, 2).join('.') : null;
}
