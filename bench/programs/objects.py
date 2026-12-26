class Account:
    def __init__(self, owner):
        self.owner = owner
        self.balance = 0
    def deposit(self, n):
        self.balance += n
        return self
    def withdraw(self, n):
        if n > self.balance:
            raise ValueError('insufficient funds')
        self.balance -= n
accounts = [Account(str(i)) for i in range(50)]
failed = 0
for i in range(60000):
    a = accounts[i % 50]
    try:
        if i % 3:
            a.deposit(i % 7)
        else:
            a.withdraw(i % 11)
    except ValueError:
        failed += 1
print(failed, sum([a.balance for a in accounts]))
