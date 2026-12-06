import type { Metadata } from "next";
import Link from "next/link";
import { CONTACT_URL, LegalPage } from "@/components/legal/LegalPage";

export const metadata: Metadata = { title: "Terms of Service · Photo Op Planner" };

export default function TermsPage() {
  return (
    <LegalPage title="Terms of Service">
      <p>By creating an account or using Photo Op Planner you agree to these terms. If you do not agree, do not use the service.</p>

      <h2>The service</h2>
      <p>Photo Op Planner is a trip-planning tool. It is provided &quot;as is&quot; and may change, be interrupted, or be discontinued at any time.</p>

      <h2>Your account</h2>
      <ul>
        <li>You must give a real email address and keep your password secret. You are responsible for activity on your account.</li>
        <li>You must be at least 13 years old.</li>
        <li>If you sign in with Google, Google&apos;s own terms apply to that sign-in.</li>
        <li>We may suspend or remove accounts that break these terms or abuse the service.</li>
      </ul>

      <h2>Your content</h2>
      <p>You keep ownership of the trips, notes and photos you add. You give us permission to store, process and display them as needed to run the service, including to people you share a link with and people you invite to edit a trip. Only upload photos you have the right to use, and nothing illegal. Photo storage is limited to 2 GB per account, and there is also a limit for all accounts together; when it is reached, new uploads are paused for every account except the app owner&apos;s.</p>

      <h2>Shared trips</h2>
      <ul>
        <li>The owner of a trip can invite other people to it by email address or by a link. You are responsible for who you invite and for any invite link you share: anyone who has the link and an account can join until it expires, runs out of uses or you revoke it.</li>
        <li>People who join are editors. Editors can add, change, delete and reorder stops and change the trip&apos;s name and date, and what they delete is gone for everyone. Deleting a stop, including by an editor, also deletes the photo uploaded to it. Only the owner can delete the trip, manage the read-only share link or invite and remove people.</li>
        <li>The owner can remove anyone from a trip at any time, and an editor can leave at any time. Everyone on a trip can see the others&apos; names and email addresses and a list of the trip&apos;s recent changes (see the <Link href="/privacy">Privacy Policy</Link>).</li>
        <li>Only invite people you have a reason to invite and do not share an invitation link publicly. If you delete your account, the trips you own are deleted for everyone on them.</li>
      </ul>

      <h2>Acceptable use</h2>
      <ul>
        <li>No attempts to break, probe or overload the service, or to access other people&apos;s data.</li>
        <li>No automated scraping or bulk use of the search, weather, route or place features; they rely on third-party services with their own limits.</li>
        <li>No uploading malware or unlawful content.</li>
        <li>Paid map and search features have monthly limits for each account and each network. When a limit is reached, that feature stops until the month ends.</li>
        <li>The free weather, map-data and park services the app relies on have limits for all users together and for each account. When one is reached, that information is missing until the limit resets. The app says so in most cases: for weather, new suggestions, trail and parking lookups and, when you use Optimize, opening hours and park alerts.</li>
      </ul>

      <h2>Safety and accuracy</h2>
      <p>Sun times, weather, route times, place suggestions and opening details are estimates from third-party data and can be wrong or out of date. Check conditions, closures, permits, property boundaries and local laws yourself, and use your own judgment about driving and safety. Do not use the app while driving. Respect private land and wildlife. Hike routes, distances, the parking spots and road ends the app suggests (which may be private, closed, full or on a different road from the stop), the trail line drawn from a road end (which may be missing, wrong or a straight line where no trail is mapped), park closure alerts and opening hours come from public data (OpenStreetMap, National Park Service) and may be incomplete, wrong or out of date; trails and roads can be closed or unsafe. Using your location for Optimize is optional, and you can turn it off at any time.</p>

      <h2>Third-party services</h2>
      <p>Maps, places, weather and photos come from other providers (see the <Link href="/privacy">Privacy Policy</Link>). Their terms apply to that data, including attribution requirements: map data © Mapbox and © OpenStreetMap contributors; trail data from OpenStreetMap contributors, Mapbox and the National Park Service; weather from Open-Meteo; place photos from Wikimedia Commons, Wikipedia and Flickr under their own licences.</p>

      <h2>Disclaimer and liability</h2>
      <p>To the fullest extent the law allows, the service is provided without warranties of any kind, and we are not liable for indirect or consequential losses, lost data, missed shots, travel costs, or any injury or loss arising from use of the service. Keep your own copy of anything important. Nothing here limits liability that cannot be limited by law.</p>

      <h2>Ending</h2>
      <p>You can stop using the service at any time and delete your account in Settings, which also deletes the trips you own, including any shared with other people. We may end or change the service with or without notice.</p>

      <h2>Changes</h2>
      <p>We may update these terms; continuing to use the service after a change means you accept it. The date above shows the latest version.</p>

      <h2>Contact</h2>
      <p>Questions: <a href={CONTACT_URL}>open an issue</a> on the project page.</p>
    </LegalPage>
  );
}
