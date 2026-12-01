export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const base = process.env.H1_PANEL_API_URL;
  const token = process.env.PANEL_API_TOKEN;

  if (!base || !token) {
    return res.status(500).json({
      ok: false,
      error: "API settings missing"
    });
  }

  try {
    const response = await fetch(
      `${base.replace(/\/+$/, "")}/inbounds`,
      {
        headers: {
          Authorization: `Bearer ${token}`
        }
      }
    );

    const data = await response.json();

    return res.status(response.status).json(data);
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: "Connection failed"
    });
  }
}
