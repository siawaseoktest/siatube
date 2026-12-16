// Missing img selects Base64 (txt) until img becomes required.
export function parseImageMode(value) {
  if (value === undefined) return "txt";
  if (value === "txt" || value === "url" || value === "youtube") return value;
  throw Object.assign(new Error("img must be txt, url or youtube"), { statusCode: 400 });
}

export function imageModeMiddleware(req, res, next) {
  try {
    res.locals.img = parseImageMode(req.query.img);
    next();
  } catch (error) {
    res.status(error.statusCode).json({ error: error.message });
  }
}
