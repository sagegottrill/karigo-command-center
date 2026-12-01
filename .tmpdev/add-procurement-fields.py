import io, sys

p = "/var/www/fleetopsx-api/prisma/schema.prisma"
src = io.open(p, encoding="utf-8").read()

start = src.find("model ProcurementRequest {")
if start < 0:
    print("FAILED: ProcurementRequest model not found")
    sys.exit(1)
end = src.find("\n}", start)
block = src[start:end]
if "requestedBy" in block:
    print("skip: ProcurementRequest already carries requestedBy")
    sys.exit(0)

add = (
    "  /// Who raised the buy (the mobile form's Requested By) - optional.\n"
    "  requestedBy String?\n"
    "  /// Free note attached to the request (the mobile form's Note).\n"
    "  note        String?\n"
)
io.open(p, "w", encoding="utf-8", newline="").write(
    src[:end] + add + src[end:]
)
print("ok: requestedBy + note added to ProcurementRequest")
