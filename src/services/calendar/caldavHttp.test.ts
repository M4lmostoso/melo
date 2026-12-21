import { listCalDavCalendars } from "./caldavHttp";

const mockTauriFetch = vi.fn();
vi.mock("@tauri-apps/plugin-http", () => ({
  fetch: (...args: unknown[]) => mockTauriFetch(...args),
}));

function multistatus(body: string) {
  return { status: 207, ok: true, text: async () => `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${body}</D:multistatus>` };
}

const HOME = "https://p42-caldav.icloud.com:443/1234/calendars/";

describe("listCalDavCalendars", () => {
  beforeEach(() => {
    mockTauriFetch.mockReset();
  });

  it("follows iCloud discovery to the partition host and skips VTODO-only lists", async () => {
    mockTauriFetch
      // base URL → principal
      .mockResolvedValueOnce(multistatus(
        `<D:response><D:href>/</D:href><D:propstat><D:prop><D:current-user-principal><D:href>/1234/principal/</D:href></D:current-user-principal></D:prop></D:propstat></D:response>`,
      ))
      // principal → calendar home on another host
      .mockResolvedValueOnce(multistatus(
        `<D:response><D:href>/1234/principal/</D:href><D:propstat><D:prop><C:calendar-home-set><D:href>${HOME}</D:href></C:calendar-home-set></D:prop></D:propstat></D:response>`,
      ))
      // home listing
      .mockResolvedValueOnce(multistatus(
        `<D:response><D:href>/1234/calendars/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>` +
        `<D:response><D:href>/1234/calendars/home/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Casa</D:displayname><C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set></D:prop></D:propstat></D:response>` +
        `<D:response><D:href>/1234/calendars/tasks/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Promemoria</D:displayname><C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set></D:prop></D:propstat></D:response>` +
        `<D:response><D:href>/1234/calendars/work/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Lavoro</D:displayname></D:prop></D:propstat></D:response>`,
      ));

    const cals = await listCalDavCalendars("https://caldav.icloud.com", "u@icloud.com", "pw");

    expect(mockTauriFetch.mock.calls[2][0]).toBe(HOME);
    expect(cals.map((c) => c.displayName)).toEqual(["Casa", "Lavoro"]);
    expect(cals[0].remoteId).toBe("https://p42-caldav.icloud.com/1234/calendars/home/");
    expect(cals[0].isPrimary).toBe(true);
  });
});
