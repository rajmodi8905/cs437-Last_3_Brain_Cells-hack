import { useState } from 'react';
import type { HostingInfo } from '../contract/hosting';

/** The operator's UTC time as students read it, like "31 May 2027 at 23:59 IST". */
const inIndia = (utc: string) =>
  `${new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(utc))} IST`;

/** Who runs the server this device is set up with and until when, as its operator set them. */
export function HostingNotice({ hosting: { operator, endsAt } }: { hosting: HostingInfo }) {
  const [openedAt] = useState(() => Date.now());
  return (
    <>
      {operator && (
        <p>
          {operator.name} runs this server. Ask them about it at{' '}
          <a href={`mailto:${operator.contact}`}>{operator.contact}</a>.
        </p>
      )}
      {!endsAt ? (
        <p>
          Cloud access and export end when this server closes. No date is set. Keep your own copy of
          important originals.
        </p>
      ) : Date.parse(endsAt) > openedAt ? (
        <p>
          Cloud access and export end on {inIndia(endsAt)}. Download your cloud export before then.
        </p>
      ) : (
        <p>This server was due to close on {inIndia(endsAt)}. Download your cloud export now.</p>
      )}
    </>
  );
}
