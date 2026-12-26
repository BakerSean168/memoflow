/** Persistent Chromium partition shared by Profile windows and deletion. */
export function getProfilePartition(profileId: string): string {
  return `persist:profile-${profileId}`;
}

/** On-disk directory name Electron derives from a `persist:` partition. */
export function getProfilePartitionDirectoryName(profileId: string): string {
  return `profile-${profileId}`;
}

export function getT3PartitionDirectoryName(profileId: string): string {
  return 't3-profile-' + profileId;
}

export function t3ProfilePartition(profileId: string): string {
  return 'persist:' + getT3PartitionDirectoryName(profileId);
}
