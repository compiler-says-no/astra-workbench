import os

def get_size(start_path = '.'):\n    total_size = 0\n    for dirpath, dirnames, filenames in os.walk(start_path):\n        for f in filenames:\n            fp = os.path.join(dirpath, f)\n            total_size += os.path.getsize(fp)\n    return total_size\n
if __name__ == '__main__':\n    current_directory_size = get_size()\n    print(f'Current directory size: {current_directory_size} bytes')
