// Who runs a pilot server and until when. The operator sets it on the server
// (docs/pilot/campus-hosting.md), `/config` sends it, and the app shows it after Auto-sync is set
// up. Every part is optional: an older server sends nothing, and the app then says that no date is
// set.
export interface HostingInfo {
  /** Who can be asked about the service, and who can read what is not end-to-end encrypted. */
  operator?: { name: string; contact: string };
  /** The planned end of cloud access and export, in UTC (`2027-05-31T18:29:00Z`). */
  endsAt?: string;
}
