import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import OAuthConsentGate from "./OAuthConsentGate";

/**
 * Where Claude's sign-in lands. The OAuth server is Supabase's; what is pinned
 * here is the page's part: it shows who is asking and what they get, and
 * approving or declining hands the browser back where Supabase says.
 */

const mockOauth = {
  getAuthorizationDetails: jest.fn(),
  approveAuthorization: jest.fn(),
  denyAuthorization: jest.fn(),
};
jest.mock("../supabaseClient", () => ({ getSupabase: () => ({ auth: { oauth: mockOauth } }), isSupabaseConfigured: true }));

const at = (search) => ({ pathname: "/oauth/consent", search, assign: jest.fn() });

beforeEach(() => {
  mockOauth.getAuthorizationDetails.mockResolvedValue({
    data: { authorization_id: "auth-1", client: { name: "Claude" }, redirect_uri: "https://claude.ai/api/mcp/auth_callback", scope: "" },
    error: null,
  });
  mockOauth.approveAuthorization.mockResolvedValue({ data: { redirect_url: "https://claude.ai/back?code=1" }, error: null });
  mockOauth.denyAuthorization.mockResolvedValue({ data: { redirect_url: "https://claude.ai/back?error=denied" }, error: null });
});

test("any other page renders the app", () => {
  render(
    <OAuthConsentGate location={{ pathname: "/", search: "" }}>
      <p>the app</p>
    </OAuthConsentGate>
  );
  expect(screen.getByText("the app")).toBeInTheDocument();
});

test("says who is asking and what they get, and Allow returns to them with a code", async () => {
  const location = at("?authorization_id=auth-1");
  render(<OAuthConsentGate location={location}>app</OAuthConsentGate>);
  expect(await screen.findByRole("heading", { name: /Claude wants to use your Canopy Budget books/ })).toBeInTheDocument();
  expect(screen.getByText(/only if you turn on/)).toBeInTheDocument();
  userEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() => expect(location.assign).toHaveBeenCalledWith("https://claude.ai/back?code=1"));
  expect(mockOauth.approveAuthorization).toHaveBeenCalledWith("auth-1");
});

test("Don't allow returns to them with a refusal", async () => {
  const location = at("?authorization_id=auth-1");
  render(<OAuthConsentGate location={location}>app</OAuthConsentGate>);
  userEvent.click(await screen.findByRole("button", { name: "Don't allow" }));
  await waitFor(() => expect(location.assign).toHaveBeenCalledWith("https://claude.ai/back?error=denied"));
});

test("an approval already given goes straight back", async () => {
  mockOauth.getAuthorizationDetails.mockResolvedValue({ data: { redirect_url: "https://claude.ai/back?code=2" }, error: null });
  const location = at("?authorization_id=auth-1");
  render(<OAuthConsentGate location={location}>app</OAuthConsentGate>);
  await waitFor(() => expect(location.assign).toHaveBeenCalledWith("https://claude.ai/back?code=2"));
});

test("a link with no request says so", async () => {
  render(<OAuthConsentGate location={at("")}>app</OAuthConsentGate>);
  expect(await screen.findByRole("alert")).toHaveTextContent(/missing its request/);
});
