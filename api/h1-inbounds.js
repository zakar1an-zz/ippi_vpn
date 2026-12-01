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

    if (!response.ok || data.ok === false) {
      return res.status(response.status).json({
        ok: false,
        error: "H1 API request failed"
      });
    }

    const inbounds = Array.isArray(data)
      ? data
      : data.inbounds || data.obj || [];

    return res.status(200).json({
      ok: true,
      inbounds: inbounds.map(item => ({
        id: item.id,
        remark: item.remark,
        port: item.port,
        protocol: item.protocol,
        network: item.network,
        status: item.status
      }))
    });
  } catch {
    return res.status(500).json({
      ok: false,
      error: "Connection failed"
    });
  }
}
