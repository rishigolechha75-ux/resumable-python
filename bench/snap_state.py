# A tool-using program paused in the middle of its work, holding N records.
records = [{'id': i, 'name': 'item ' + str(i), 'price': i * 1.5, 'tags': ['a', 'b']} for i in range(N)]
total = 0
for r in records:
    total += r['price']
reply = ask('approve', total)
print(reply, len(records), total)
