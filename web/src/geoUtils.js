const EARTH_RADIUS_M = 6371007.18;

/** Great-circle distance in metres between two {lat, lng} points. */
export function haversineM(a, b) {
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** Length in metres of a polyline of {lat, lng} points. */
export function pathLengthM(points) {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) total += haversineM(points[i - 1], points[i]);
  return total;
}

/**
 * The part of `polyline` still ahead of `position`: the driver's current location followed by
 * every vertex after the nearest one. Lets the map show only the road left to travel.
 */
export function remainingPath(polyline, position) {
  if (!Array.isArray(polyline) || polyline.length === 0 || !position) return polyline ?? [];
  let nearest = 0;
  let best = Infinity;
  for (let i = 0; i < polyline.length; i += 1) {
    const d = haversineM(position, polyline[i]);
    if (d < best) {
      best = d;
      nearest = i;
    }
  }
  return [{ lat: position.lat, lng: position.lng }, ...polyline.slice(nearest + 1)];
}
