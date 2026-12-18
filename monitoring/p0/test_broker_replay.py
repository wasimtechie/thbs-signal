"""Local replay drill with an isolated consumer group. Never reset live offsets."""
import json
import os
import subprocess
import sys
from uuid import uuid4
from confluent_kafka import Consumer,TopicPartition
from network_stream import BROKER,EVENT_TOPIC,deliver


def client(group):
    return Consumer({"group.id":group,"bootstrap.servers":BROKER,"enable.auto.commit":False,
                     "enable.auto.offset.store":False})


def replay(group, offset, crash):
    c=client(group)
    target=TopicPartition(EVENT_TOPIC,0,offset)
    c.assign([target])
    record=c.poll(10)
    assert record is not None and record.error() is None and record.offset()==offset
    row=json.loads(record.value())
    row["position"]={"topic":record.topic(),"offset":offset,"partition":0}
    result=deliver([row])
    if crash:
        os._exit(37)
    assert result["duplicates"]==1 and result["accepted"]==0
    assert c.committed([target],timeout=6)[0].offset<0
    c.commit(offsets=[TopicPartition(EVENT_TOPIC,0,offset+1)],asynchronous=False)
    assert c.committed([target],timeout=6)[0].offset==offset+1
    c.close()


if __name__=="__main__":
    if len(sys.argv)>1:
        replay(sys.argv[1],int(sys.argv[2]),True)
    else:
        group="signal-local-replay-"+uuid4().hex
        c=client(group)
        _,high=c.get_watermark_offsets(TopicPartition(EVENT_TOPIC,0),timeout=8)
        c.close()
        assert high>0
        offset=high-1
        child=subprocess.run([sys.executable,__file__,group,str(offset)],timeout=20)
        assert child.returncode==37
        replay(group,offset,False)
        print("PASS: crash after database acknowledgement, replay rejected as duplicate, isolated offset committed")
