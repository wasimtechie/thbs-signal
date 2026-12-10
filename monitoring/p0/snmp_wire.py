"""SNMPv2c messages for the isolated GET-only simulator and trap receiver."""

from hmac import compare_digest

from pyasn1.codec.ber import decoder, encoder
from pyasn1.error import PyAsn1Error
from pysnmp.proto.api import v2c

MAX_PACKET = 4096


def decode(packet, community):
    if len(packet) > MAX_PACKET:
        raise ValueError("SNMP message exceeds the fixture limit")
    try:
        message, remainder = decoder.decode(packet, asn1Spec=v2c.Message())
        if remainder or int(v2c.apiMessage.get_version(message)) != 1:
            raise ValueError("Expected one SNMPv2c message")
        if not compare_digest(v2c.apiMessage.get_community(message).asOctets(), community):
            raise ValueError("Invalid simulator credential")
        return message
    except (PyAsn1Error, TypeError) as exc:
        raise ValueError("Malformed SNMP message") from exc


def encode(pdu, community):
    message = v2c.Message()
    v2c.apiMessage.set_defaults(message)
    v2c.apiMessage.set_community(message, community)
    v2c.apiMessage.set_pdu(message, pdu)
    return encoder.encode(message)


def read_request(community, names):
    pdu = v2c.GetRequestPDU()
    v2c.apiPDU.set_defaults(pdu)
    v2c.apiPDU.set_varbinds(pdu, [(name, v2c.Null("")) for name in names])
    return v2c.apiPDU.get_request_id(pdu), encode(pdu, community)


def read_answer(packet, community, request_id, names):
    reply = v2c.apiMessage.get_pdu(decode(packet, community))
    if (not reply.isSameTypeWith(v2c.ResponsePDU())
            or v2c.apiPDU.get_request_id(reply) != request_id
            or int(v2c.apiPDU.get_error_status(reply)) != 0):
        raise ValueError("Unexpected SNMP response")
    values = v2c.apiPDU.get_varbinds(reply)
    if [str(name) for name, _ in values] != names:
        raise ValueError("Unexpected SNMP object names")
    return [value for _, value in values]


def answer_request(packet, community, data):
    request = v2c.apiMessage.get_pdu(decode(packet, community))
    if not request.isSameTypeWith(v2c.GetRequestPDU()):
        raise ValueError("The fixture accepts GET requests only")
    answer = v2c.apiPDU.get_response(request)
    v2c.apiPDU.set_varbinds(answer, [
        (name, data.get(str(name), v2c.NoSuchObject())) for name, _ in v2c.apiPDU.get_varbinds(request)
    ])
    return encode(answer, community)


def sendable_trap(community, bindings):
    pdu = v2c.SNMPv2TrapPDU()
    v2c.apiPDU.set_defaults(pdu)
    v2c.apiPDU.set_varbinds(pdu, bindings)
    return encode(pdu, community)


def trap_bindings(packet, community):
    pdu = v2c.apiMessage.get_pdu(decode(packet, community))
    if not pdu.isSameTypeWith(v2c.SNMPv2TrapPDU()):
        raise ValueError("Expected an SNMPv2c trap")
    return {str(name): value for name, value in v2c.apiPDU.get_varbinds(pdu)}
